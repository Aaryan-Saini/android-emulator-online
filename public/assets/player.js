(() => {
  const { el, icon, toast, api, copy } = Handset;
  const $ = (id) => document.getElementById(id);
  // Settings kept in this browser. Storage can be full or blocked: that must never break the page.
  const prefs = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  };

  const appId = location.pathname.split('/')[2];
  const params = new URLSearchParams(location.search);
  // Inside the two-phone page (/duo/…) each phone is this page in a frame: `embed` gives it a compact look, and
  // `slot` keeps each frame's phone apart (frames share the tab's sessionStorage).
  const embed = params.get('embed') === '1';
  const slot = /^[12]$/.test(params.get('slot') || '') ? params.get('slot') : '';
  const storeKey = `handset.session.${appId}${slot ? `.${slot}` : ''}`;
  if (embed) document.body.classList.add('embed');
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
  const screenEl = $('screen');
  const phone = $('phone');
  const stage = $('stage');

  let app = null;
  let login = null; // { id, label, state: 'working' | 'failed', step, message }
  let sessionId = null;
  // Every phone in use on this PC, this one marked Current (header button; not inside the two-phone page's frames).
  const inUse = embed ? null : Handset.phonesInUse({ current: () => sessionId, onCurrentEnded: () => leaveSession() });

  // The session was ended with × in the "phones in use" list (here or in another tab): this tab closes. Browsers only
  // let a script close tabs it opened (or with one history entry), so if the page is still here a moment later it
  // goes to the home page instead. In a two-phone frame the two-phone page closes this pane.
  let leaving = false;
  function leaveSession() {
    if (leaving) return;
    leaving = true;
    sessionStorage.removeItem(storeKey);
    if (embed) return parent.postMessage({ type: 'duo-ended', slot }, location.origin);
    window.close();
    setTimeout(() => location.replace('/'), 150);
  }
  let ws = null;
  let state = 'connecting';
  let size = { w: 1080, h: 2400 };
  let expiresAt = null;
  let retries = 0;
  let rtt = null;
  let fps = 0;
  let warnedMinute = false;

  // ======================================================================
  // Video: H.264 Annex B packets from scrcpy -> WebCodecs -> canvas
  // ======================================================================
  const hex = (n) => n.toString(16).padStart(2, '0');
  function codecFromConfig(b) {
    for (let i = 0; i + 4 < b.length; i++) {
      if (b[i] !== 0 || b[i + 1] !== 0) continue;
      const start = b[i + 2] === 1 ? i + 3 : b[i + 2] === 0 && b[i + 3] === 1 ? i + 4 : -1;
      if (start < 0 || start + 3 >= b.length) continue;
      if ((b[start] & 0x1f) === 7) return `avc1.${hex(b[start + 1])}${hex(b[start + 2])}${hex(b[start + 3])}`;
    }
    return null;
  }

  const video = {
    decoder: null,
    codec: null,
    config: null,
    needKey: true,
    pending: null,
    raf: 0,
    frames: 0,
    errors: 0,
    accel: 'prefer-software',
    gotFrame: false,

    async init() {
      // Software decoding returns every frame immediately; some hardware decoders hold the last frame back.
      try {
        const r = await VideoDecoder.isConfigSupported({ codec: 'avc1.42c029', hardwareAcceleration: 'prefer-software', optimizeForLatency: true });
        if (!r.supported) this.accel = 'no-preference';
      } catch {
        this.accel = 'no-preference';
      }
    },

    setup(codec) {
      if (this.decoder && this.decoder.state === 'configured' && this.codec === codec) return;
      this.close();
      this.codec = codec;
      // A decoder that was already replaced or closed must not draw frames or reset the current one when it reports
      // a late error; its output is dropped instead.
      const d = new VideoDecoder({
        output: (f) => (this.decoder === d ? this.output(f) : f.close()),
        error: (e) => this.decoder === d && this.fail(e),
      });
      this.decoder = d;
      this.decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: this.accel });
      this.needKey = true;
    },

    push(flags, pts, data) {
      if (flags & 1) {
        this.config = data.slice();
        const codec = codecFromConfig(this.config);
        if (codec) this.setup(codec);
        return;
      }
      if (!this.decoder || this.decoder.state !== 'configured') return;
      const key = (flags & 2) !== 0;
      if (this.needKey && !key) return;
      if (!key && this.decoder.decodeQueueSize > 6) {
        // Decoder is falling behind: drop to the next keyframe rather than lag.
        this.needKey = true;
        send({ t: 'reset-video' });
        return;
      }
      let payload = data;
      if (key && this.config) {
        payload = new Uint8Array(this.config.length + data.length);
        payload.set(this.config, 0);
        payload.set(data, this.config.length);
      }
      try {
        this.decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: pts, data: payload }));
        this.needKey = false;
      } catch (e) {
        this.fail(e);
      }
    },

    // Even pacing: frames often arrive in bursts (two at once, then a gap). Drawn on arrival, the first of a pair
    // is never seen and the gap after it reads as a stutter. So frames are shown at the pace the phone captured
    // them (their timestamps), at most one per screen refresh, held back by a few milliseconds at most.
    // If the tab is hidden, only the newest frame is kept.
    queue: [],
    base: null, // arrival time minus capture time of the earliest-arriving recent frame (ms)
    lastAt: 0,
    tick: 0,
    output(frame) {
      if (document.hidden) {
        if (this.pending) this.pending.close();
        this.pending = frame;
        return;
      }
      if (this.pending) {
        this.pending.close();
        this.pending = null;
      }
      const now = performance.now();
      const offset = now - frame.timestamp / 1000;
      // After a still screen (no frames), the next frame starts a new timeline; otherwise follow the earliest
      // arrivals, drifting slowly so a lasting slowdown does not keep every frame late.
      if (this.base === null || now - this.lastAt > 400 || offset < this.base) this.base = offset;
      else this.base += (offset - this.base) * 0.02;
      this.lastAt = now;
      frame.due = frame.timestamp / 1000 + this.base + 4;
      this.queue.push(frame);
      if (!this.tick) this.tick = requestAnimationFrame((t) => this.present(t));
    },

    present(now) {
      this.tick = 0;
      // Of the frames that are due by this refresh, show the newest; the older ones would be covered anyway.
      let show = null;
      while (this.queue.length && (this.queue[0].due <= now + 8 || this.queue.length > 3)) {
        if (show) show.close();
        show = this.queue.shift();
      }
      if (show) this.draw(show);
      if (this.queue.length) this.tick = requestAnimationFrame((t) => this.present(t));
    },

    flush() {
      for (const f of this.queue) f.close();
      this.queue = [];
      if (this.pending) {
        this.pending.close(); // the newest frame kept while the tab was hidden
        this.pending = null;
      }
      this.base = null;
      if (this.tick) cancelAnimationFrame(this.tick);
      this.tick = 0;
    },

    draw(f) {
      const w = f.displayWidth;
      const h = f.displayHeight;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(f, 0, 0, w, h);
      f.close();
      this.frames++;
      if (!this.gotFrame) {
        this.gotFrame = true;
        screenEl.classList.add('has-frame');
        render();
        renderStatus(); // also starts a sign-in that was waiting for the app
      }
    },

    fail(e) {
      console.warn('decoder error', e);
      this.close();
      if (++this.errors >= 2 && this.accel !== 'no-preference') this.accel = 'no-preference';
      // A fresh config + keyframe follows a reset; setup() runs again when the config arrives.
      send({ t: 'reset-video' });
    },

    close() {
      this.flush();
      if (this.decoder && this.decoder.state !== 'closed') {
        try {
          this.decoder.close();
        } catch {}
      }
      this.decoder = null;
      this.codec = null;
    },

    reset() {
      this.close();
      this.config = null;
      this.gotFrame = false;
      screenEl.classList.remove('has-frame');
    },
  };

  // Active: the phone is on screen and this window has focus, so clicks and typing go to it. Inactive: another
  // window or tab has them, or the tab is in the background; clicking in the window makes it active again.
  let pendingSignIn = null; // an account clicked while the app was still installing or opening (see signInAs)
  function renderStatus() {
    const box = $('phoneStatus');
    const on = state === 'running' && video.gotFrame;
    if (on && pendingSignIn && !login) {
      const id = pendingSignIn;
      pendingSignIn = null;
      setTimeout(() => signInAs(id), 400); // let the app's first screen settle
    }
    box.hidden = !on;
    if (!on) return;
    const active = document.hasFocus() && !document.hidden;
    box.classList.toggle('is-active', active);
    $('phoneStatusText').textContent = active ? 'Active' : 'Inactive';
  }
  addEventListener('focus', renderStatus);
  addEventListener('blur', renderStatus);
  setInterval(() => document.hidden || renderStatus(), 1000); // also follows the phone starting, stopping or reconnecting (a tab coming back runs it at once)

  document.addEventListener('visibilitychange', () => {
    // Hidden tab: the server stops the video and, after a while, freezes the phone. Shown again: it wakes it.
    send({ t: 'visibility', hidden: document.hidden });
    renderStatus();
    if (!document.hidden && video.pending) {
      const f = video.pending;
      video.pending = null;
      video.flush(); // frames queued from before the tab was hidden are older: they must not cover this one
      video.draw(f);
    }
  });

  setInterval(() => {
    fps = video.frames;
    video.frames = 0;
    if (!document.hidden) renderMeta();
  }, 1000);

  // ======================================================================
  // Layout: size the phone to the window, keep the stream's aspect ratio
  // ======================================================================
  // Compact layout (body.compact in style.css): the stream fills the screen and the buttons run along the bottom.
  // Phones and small windows get it. A phone of the two-phone page is a narrow frame on a desktop: it keeps the
  // framed phone and its side rail, unless the frame is too short for the rail or it is a touch screen.
  const compactQuery = matchMedia('(max-width: 700px), (pointer: coarse) and (max-height: 900px) and (max-width: 1024px)');
  const coarse = matchMedia('(pointer: coarse)');
  const mobile = () => (embed ? coarse.matches || innerHeight < 560 : compactQuery.matches);

  // The shape the screen was just told to take (Phone menu, or a new phone getting the saved screen): the frame on
  // the page takes it at once, before the phone's video has turned, so a pick shows straight away and the new
  // picture is never squeezed into the old frame. Cleared when the video arrives in that shape, GRACE_MS after the
  // phone has taken the change (status.display) if the video still has not turned (the app keeps its own
  // orientation, e.g. landscape-only on tablets), or after EXPECT_MS at most (servers that don't send display).
  let expect = null; // { ar } width / height of the picked shape
  let expectTimer = 0;
  const EXPECT_MS = 5000;
  const GRACE_MS = 2500; // the video took 0.5-2.2 s to turn after the change on a busy PC (2026-12-14)
  // Shapes this app did not turn to on this page (size-orient): picked again, the frame stays as the video is.
  const refused = new Set();
  const giveUp = () => {
    if (expect) refused.add(expect.key);
    expect = null;
    layout();
    renderDevice();
  };
  function expectApplied(display) {
    if (!expect || !display || display.size !== displayPref.size || display.orient !== displayPref.orient) return;
    clearTimeout(expectTimer);
    expectTimer = setTimeout(giveUp, GRACE_MS);
  }
  const shapeAr = { phone: 464 / 1024, tablet: 640 / 1024 }; // upright width / height, updated from the real video
  const sameShape = (a, b) => Math.abs(a - b) / b < 0.06;
  function expectShape() {
    const upright = shapeAr[displayPref.size === 'tablet' ? 'tablet' : 'phone'];
    const ar = displayPref.orient === 'landscape' ? 1 / upright : upright;
    const key = `${displayPref.size}-${displayPref.orient}`;
    clearTimeout(expectTimer);
    expect = sameShape(size.w / size.h, ar) || refused.has(key) ? null : { ar, key };
    if (expect) expectTimer = setTimeout(giveUp, EXPECT_MS);
    layout();
  }
  function videoShape(w, h) {
    const ar = w / h;
    const upright = Math.min(ar, 1 / ar);
    shapeAr[upright > 0.55 ? 'tablet' : 'phone'] = upright;
    if (expect && sameShape(ar, expect.ar)) {
      expect = null;
      clearTimeout(expectTimer);
    }
  }

  function layout() {
    document.body.classList.toggle('compact', mobile());
    const ar = expect ? expect.ar : size.w / size.h;
    const landscape = ar > 1;
    phone.classList.toggle('landscape', landscape);
    let maxW;
    let maxH;
    if (document.fullscreenElement === stage) {
      maxW = innerWidth - (landscape ? 0 : 160);
      maxH = innerHeight;
    } else if (mobile()) {
      const rig = phone.parentElement;
      const tools = rig.querySelector('.tools');
      maxW = rig.clientWidth;
      maxH = rig.clientHeight - tools.offsetHeight;
    } else if (embed) {
      // One half of the two-phone page: no account panel or hint around it, so the phone takes the whole height.
      // Room for the stage's padding and the phone's own edge (bezel) on both sides.
      const toolsW = 22 + 56;
      maxW = stage.clientWidth - toolsW - 80;
      maxH = Math.min(stage.clientHeight - 84, landscape ? 760 : 1000);
    } else {
      const toolsW = 22 + 56;
      // The account list sits at the left edge; keep the centred phone clear of it on both sides.
      const panel = $('accounts');
      const side = panel.hidden || !panel.offsetWidth ? 0 : panel.offsetLeft + panel.offsetWidth + 32;
      maxW = side ? stage.clientWidth - 2 * side - toolsW : stage.clientWidth - 48 - toolsW - 40;
      maxH = stage.clientHeight - 48 - 18 * 2 - 40;
      maxH = Math.min(maxH, landscape ? 760 : 940);
    }
    let h = maxH;
    let w = h * ar;
    if (w > maxW) {
      w = maxW;
      h = w / ar;
    }
    w = Math.max(120, Math.floor(w));
    h = Math.max(120, Math.floor(h));
    screenEl.style.width = `${w}px`;
    screenEl.style.height = `${h}px`;
    const short = Math.min(w, h);
    const framed = !mobile() && document.fullscreenElement !== stage;
    // A tablet screen is squarer than a phone's (10:16 against about 9:20): draw it with a tablet's flatter
    // corners and slimmer edge.
    const tablet = Math.min(ar, 1 / ar) > 0.55;
    phone.classList.toggle('tablet', tablet);
    phone.style.setProperty('--bezel-w', framed ? `${Math.max(7, Math.round(short * (tablet ? 0.022 : 0.028)))}px` : '0px');
    phone.style.setProperty('--screen-r', framed ? `${Math.round(short * (tablet ? 0.035 : 0.1))}px` : '0px');
    requestQuality();
  }

  // Ask the phone to encode exactly the pixels this screen shows. Less to encode = smoother and lower lag.
  let streamMax = 0;
  let qualityTimer = 0;
  // High-density screens get at most 1.5x: beyond that the extra sharpness costs a lot of smoothness.
  const wantedSize = () => Math.round(Math.max(screenEl.clientWidth, screenEl.clientHeight) * Math.min(1.5, window.devicePixelRatio || 1));
  function requestQuality() {
    clearTimeout(qualityTimer);
    qualityTimer = setTimeout(() => {
      const want = wantedSize();
      if (!streamMax || !ws || ws.readyState !== 1) return;
      if (Math.abs(want - streamMax) / streamMax < 0.15) return;
      streamMax = want;
      send({ t: 'quality', max: want });
    }, 500);
  }
  addEventListener('resize', layout);
  document.addEventListener('fullscreenchange', layout);
  new ResizeObserver(layout).observe(stage);

  // ======================================================================
  // UI state
  // ======================================================================
  function renderMeta() {
    const parts = [];
    if (state === 'running' || state === 'installing' || state === 'launching') {
      parts.push('Pixel 7', 'Android 15');
      if (expiresAt) {
        const left = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
        parts.push(`${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left`);
        if (left <= 60 && left > 0 && !warnedMinute) {
          warnedMinute = true;
          toast('One minute left in this session.');
        }
      }
      if (rtt !== null) parts.push(`${Math.max(1, rtt)} ms`);
      if (fps > 0) parts.push(`${fps} fps`);
    }
    const line = $('metaLine');
    // Spaced apart by the layout (no separator characters); the green dot shows the stream is live.
    line.replaceChildren(...parts.map((p) => el('span', {}, p)));
    line.classList.toggle('live', state === 'running' && rtt !== null);
  }

  function overlay(title, sub, { busy = true, actions = [], showIcon = true, watch = false } = {}) {
    const ov = $('overlay');
    ov.classList.remove('gone');
    ov.classList.toggle('static', !busy);
    ov.classList.toggle('watch', watch);
    $('ovTitle').textContent = title;
    $('ovSub').textContent = sub || '';
    $('ovSub').hidden = !sub;
    $('ovIcon').replaceChildren(showIcon && app ? icon(app, 64) : '');
    // Leave buttons alone when they are the same ones: the sign-in box redraws 5 times a second for its timer, and a
    // button replaced between press and release never gets the click.
    const box = $('ovActions');
    if (actions.length !== box.children.length || actions.some((a, i) => box.children[i] !== a)) box.replaceChildren(...actions);
  }
  const hideOverlay = () => $('overlay').classList.add('gone');

  // One button for the whole session (see overlay(): it must not be rebuilt while the sign-in timer ticks).
  const stopLoginBtn = el('button', {
    class: 'btn btn-ghost',
    type: 'button',
    onclick: () => {
      send({ t: 'login-cancel' });
      login = null;
      render();
      renderAccounts();
      toast('Sign-in stopped. The app is as it was left, so you can carry on by hand.');
    },
  }, 'Stop');

  let status = {};
  function render() {
    renderMeta();
    // No phone to end or set up when the app does not exist or this browser cannot show the stream.
    const noPhone = state === 'missing' || state === 'unsupported';
    $('endBtn').hidden = state === 'ended' || noPhone;
    if (noPhone) $('device').hidden = true;
    switch (state) {
      case 'connecting':
        return overlay('Connecting', '');
      case 'reconnecting':
        return overlay('Reconnecting', 'The connection dropped. Your phone is still running.');
      case 'queued':
        // "In line" only when someone else is really ahead (position 1 = first in the queue, 0 = not waiting yet).
        return overlay(
          status.message || (status.position > 0 ? 'Waiting for a free phone' : 'Getting your phone ready'),
          status.message === 'Starting a fresh phone' ? 'This takes about fifteen seconds.'
            : status.message === 'Preparing this kind of phone again' ? 'Its saved start-up state stopped working on this computer (for example after Windows changed how it runs virtual machines), so it is being set up again. About 4 minutes, once. Your app opens by itself after.'
            : status.message === 'Not enough memory for another phone' ? 'End a phone you are not using, or close another program. This one starts by itself as soon as it fits.'
            : status.message === 'Starting your other phone first' ? 'Phones start one at a time, so each one starts sooner. This one is next.'
            : status.position > 1 ? `You are number ${status.position} in line.` : status.position === 1 ? 'You are next in line.' : '',
        );
      case 'installing':
        return overlay(status.message || 'Installing', 'Large apps can take a little while.');
      case 'launching':
        return overlay(status.message || 'Opening', '');
      case 'running':
        if (!video.gotFrame) return overlay(app ? `Opening ${app.name}` : 'Opening', '');
        if (login && login.state === 'working') {
          const s = ((Date.now() - (login.startedAt || Date.now())) / 1000).toFixed(1);
          return overlay(`Signing in as ${login.label}`, `${login.step || 'Starting'}, ${s} s`, { watch: true, actions: [stopLoginBtn] });
        }
        if (login && login.state === 'failed') {
          return overlay(`Couldn’t sign in as ${login.label}`, login.message, {
            busy: false,
            actions: [
              el('button', { class: 'btn btn-ink', type: 'button', onclick: () => signInAs(login.id) }, 'Try again'),
              el('button', {
                class: 'btn btn-ghost',
                type: 'button',
                onclick: () => {
                  manual = findAccount(login.id) || null;
                  login = null;
                  render();
                  renderAccounts();
                },
              }, 'Type it in myself'),
              el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { login = null; render(); renderAccounts(); } }, 'Close'),
            ],
          });
        }
        return hideOverlay();
      case 'ended':
        return overlay(status.error ? 'Something went wrong' : 'Session ended', status.message || '', {
          busy: false,
          actions: [
            el('button', { class: 'btn btn-ink', type: 'button', onclick: () => startNew() }, 'Start a new session'),
            el('a', { class: 'btn btn-ghost', href: '/' }, 'Back to the home page'),
          ],
        });
      case 'replaced':
        return overlay('Opened somewhere else', 'This session is now showing in another tab or window.', {
          busy: false,
          actions: [el('button', { class: 'btn btn-ink', type: 'button', onclick: () => connect() }, 'Use it here')],
        });
      case 'unsupported':
        return overlay(status.message, status.sub, { busy: false, showIcon: false });
      case 'missing':
        return overlay('App not found', 'This app was deleted or the link is wrong.', {
          busy: false,
          showIcon: false,
          actions: [el('a', { class: 'btn btn-ink', href: '/' }, 'Upload an app')],
        });
      default:
    }
  }

  function setState(next, extra) {
    state = next;
    if (extra) status = { ...status, ...extra };
    render();
  }

  // ======================================================================
  // Session + connection
  // ======================================================================
  function send(msg) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  // Opened by "New phone": always a phone of its own, never the one this tab's opener had. The flag is removed from
  // the address right away, so reloading this tab keeps its phone instead of starting yet another.
  const wantsNewPhone = params.get('new') === '1';
  let freshPhone = wantsNewPhone; // also set by "Start a new session" and by switching the kind of phone
  if (wantsNewPhone) {
    sessionStorage.removeItem(storeKey); // a tab opened from this one may carry a copy of its storage
    const keep = new URLSearchParams(params);
    keep.delete('new'); // keep embed/slot
    history.replaceState(null, '', `${location.pathname}${keep.toString() ? `?${keep}` : ''}`);
  }

  // A network error (the server restarting, a Wi-Fi blip) is retried for a while before the page gives up.
  async function sessionWithRetry() {
    for (let i = 0; ; i++) {
      try {
        return await ensureSession();
      } catch (e) {
        if (e.status || i >= 15) throw e;
        setState('connecting');
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  // This PC's remembered phone settings (see /api/defaults) go first, so every browser here opens phones the same
  // way. Fetched once; a server that doesn't answer just leaves this browser's own choices.
  let defaultsLoaded = null;
  function loadDefaults() {
    defaultsLoaded = defaultsLoaded || api('/api/defaults').then(({ defaults }) => {
      if (!defaults) return;
      savedDefault = defaults;
      renderDevice(); // the Phone menu shows the default
      // Only a fresh browser (nothing chosen yet) takes the saved defaults. Once someone has picked a phone or a
      // screen here, a reload must not quietly replace their choice with the PC's default.
      if (defaults.phone && !prefs.get(PHONE_KEY)) prefs.set(PHONE_KEY, defaults.phone);
      if (!embed && (defaults.size || defaults.orient) && prefs.get(DISPLAY_KEY) === null) {
        // Used for this load only (not stored), so later changes to the default still reach a browser with no choice.
        displayPref = { ...displayPref, ...(defaults.size ? { size: defaults.size } : {}), ...(defaults.orient ? { orient: defaults.orient } : {}) };
        renderDevice();
      }
    }).catch(() => {});
    return defaultsLoaded;
  }
  // The default is changed only with "Set as default" in the Phone menu; other choices change just this phone.
  let savedDefault = {};
  async function saveDefault(change) {
    try {
      const { defaults } = await api('/api/defaults', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) });
      savedDefault = defaults || change;
      // Pressing Make default is also choosing it here: this browser's next phones open as it too.
      if (change.phone) prefs.set(PHONE_KEY, change.phone);
      const screen = [change.size && `a ${change.size} screen`, change.orient].filter(Boolean).join(', ');
      toast(change.phone ? `New phones now open as ${kindName(change.phone)} phones.` : `New phones now open with ${screen || 'this screen'}.`);
    } catch (e) {
      toast(e.message || 'Could not save the default.');
    }
    renderDevice();
  }

  async function ensureSession() {
    await loadDefaults();
    const saved = sessionStorage.getItem(storeKey);
    if (saved) {
      // Forget it only when the server says it is gone or over. Any other error (the server restarting, a network
      // blip) is passed on, so the page tries again later with the same phone instead of starting another.
      try {
        const { session } = await api(`/api/sessions/${saved}`);
        if (session.state !== 'ended') return saved;
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      sessionStorage.removeItem(storeKey);
    }
    // What is selected wins: the kind picked in this tab, else the last kind picked in this browser (pref); only a
    // browser that never picked one gets this PC's Default (the server decides that). The chosen screen goes along,
    // so the phone has that shape before the app opens instead of turning after it.
    const query = new URLSearchParams();
    const picked = sessionStorage.getItem(PICKED_KEY);
    if (picked) query.set('phone', picked);
    else if (prefs.get(PHONE_KEY)) query.set('pref', prefs.get(PHONE_KEY));
    if (!embed) {
      query.set('size', displayPref.size);
      query.set('orient', displayPref.orient);
    }
    if (freshPhone) query.set('new', '1');
    const qs = query.toString();
    const { session } = await api(`/api/apps/${appId}/sessions${qs ? `?${qs}` : ''}`, { method: 'POST' });
    sessionStorage.setItem(storeKey, session.id);
    return session.id;
  }

  // ---------- the Phone menu: every phone option behind one header button ----------
  // Kind of phone (Standard or Light), screen (phone or tablet, upright or on its side) and more phones (another
  // tab, two side by side, the link), so the header stays calm: app, accounts, this menu, End session.
  const PHONE_KEY = 'handset.phone';
  const PICKED_KEY = `handset.picked.${appId}${slot ? `.${slot}` : ''}`; // the kind chosen in this tab, kept over a reload
  const PHONE_LABELS = {
    standard: ['Standard', 'Full Android with status bar and swipe gestures. About 4 GB of memory.'],
    light: ['Light', 'Opens apps faster, about 2.5 GB. No status bar: use the buttons beside the phone.'],
  };
  const KIND_CHECK = '<svg class="kind-check" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  const kindName = (k) => (PHONE_LABELS[k] || [`${k[0].toUpperCase()}${k.slice(1)}`])[0];
  let phoneNow = null;
  let phoneKinds = [];
  let sessionOver = false;

  // Screen: remembered in this browser and applied to every new phone. The two-phone page shows phones only.
  const DISPLAY_KEY = 'handset.display';
  let displayPref = { size: 'phone', orient: 'portrait' };
  try {
    displayPref = { ...displayPref, ...JSON.parse(localStorage.getItem(DISPLAY_KEY) || '{}') };
  } catch {}
  if (embed) displayPref = { size: 'phone', orient: 'portrait' };
  let orientPickedAt = 0;
  const isLandscape = () => size.w > size.h;
  // Just picked: show the choice while the phone turns; otherwise show how the phone really is.
  const orientNow = () => (Date.now() - orientPickedAt < 4000 ? displayPref.orient : isLandscape() ? 'landscape' : 'portrait');

  const segmented = (label, options, current, pick) =>
    el(
      'div',
      { class: 'seg', role: 'group', 'aria-label': label },
      ...options.map(([value, text]) =>
        el('button', { class: `seg-btn${value === current ? ' is-on' : ''}`, type: 'button', 'aria-pressed': String(value === current), onclick: () => pick(value) }, text),
      ),
    );
  const action = (text, title, run) =>
    el('button', { class: 'menu-action', type: 'button', role: 'menuitem', title, onclick: () => (closeDeviceMenu(), run()) }, text);

  function renderDevice() {
    const parts = [];
    if (phoneKinds.length >= 2 && !sessionOver) {
      parts.push(el('p', { class: 'menu-label' }, 'Kind of phone'));
      for (const k of phoneKinds) {
        const item = el(
          'button',
          { class: `kind-item${k === phoneNow ? ' is-current' : ''}`, type: 'button', role: 'menuitemradio', 'aria-checked': String(k === phoneNow), onclick: () => chooseKind(k) },
          el('span', { class: 'kind-text' }, el('strong', {}, kindName(k)), PHONE_LABELS[k] ? el('span', { class: 'kind-desc' }, PHONE_LABELS[k][1]) : null),
        );
        item.insertAdjacentHTML('beforeend', KIND_CHECK);
        // The kind new phones open as: marked here, and any other kind can be made the default in one click.
        // Saving only works on the PC this runs on (app.canManage); a visitor on a shared link just sees which is the default.
        const mark = savedDefault.phone === k
          ? el('span', { class: 'kind-default' }, 'Default')
          : !(app && app.canManage) ? null
          : el('button', { class: 'kind-default is-action', type: 'button', title: `Open new phones as ${kindName(k)}`, onclick: (e) => { e.stopPropagation(); saveDefault({ phone: k }); } }, 'Make default');
        parts.push(el('div', { class: 'kind-row' }, item, ...(mark ? [mark] : [])));
      }
    }
    if (!embed) {
      parts.push(el('p', { class: 'menu-label' }, 'Screen'));
      parts.push(segmented('Screen size', [['phone', 'Phone'], ['tablet', 'Tablet']], displayPref.size, (v) => chooseDisplay('size', v)));
      parts.push(segmented('Orientation', [['portrait', 'Portrait'], ['landscape', 'Landscape']], orientNow(), (v) => chooseDisplay('orient', v)));
      parts.push(el('hr', { class: 'kind-sep' }));
      parts.push(action('New phone', 'This app on another phone, in a new tab', () => window.open(`${location.pathname}?new=1`, '_blank', 'noopener')));
      // The left phone carries on with this one cleanly via slot 1 storage (no extra phone booted); the right one is new.
      if (displayPref.size !== 'tablet') {
        parts.push(action('Two phones side by side', 'This phone and a new one, on one page', () => {
          try {
            if (sessionId) sessionStorage.setItem(`handset.session.${appId}.1`, sessionId);
            sessionStorage.removeItem('handset.duo');
          } catch {}
          if (ws) {
            ws.onclose = null;
            ws.close();
          }
          location.href = `/duo/${appId}`;
        }));
      }
      parts.push(action('Copy link', 'Anyone who opens it gets their own phone', copyLink));
    }
    $('deviceMenu').replaceChildren(...parts);
    $('device').hidden = !parts.length || state === 'missing' || state === 'unsupported';
    const kind = phoneKinds.length >= 2 && phoneNow ? `${kindName(phoneNow)} ` : '';
    const shape = displayPref.size === 'tablet' ? 'tablet' : 'phone';
    $('deviceLabel').textContent = kind ? `${kind}${shape}` : shape[0].toUpperCase() + shape.slice(1);
  }
  function onPhoneStatus(msg) {
    phoneKinds = Array.isArray(msg.phones) ? msg.phones : [];
    if (msg.phone) phoneNow = msg.phone;
    sessionOver = msg.state === 'ended';
    renderDevice();
  }
  function closeDeviceMenu() {
    $('deviceMenu').hidden = true;
    $('deviceBtn').setAttribute('aria-expanded', 'false');
  }
  function chooseDisplay(group, value) {
    if (group === 'orient') orientPickedAt = Date.now();
    displayPref = { ...displayPref, [group]: value };
    prefs.set(DISPLAY_KEY, JSON.stringify(displayPref));
    send({ t: 'display', [group]: value });
    expectShape(); // the frame turns now; the video follows
    if (group === 'size') toast(value === 'tablet' ? 'Switching to a tablet screen…' : 'Switching to a phone screen…');
    renderDevice(); // the menu stays open, so size and orientation can both be set
  }
  // A new phone starts as an upright phone: give it the chosen screen once it is ready.
  function applyDisplay() {
    if (displayPref.size === 'tablet' || displayPref.orient === 'landscape') {
      send({ t: 'display', size: displayPref.size, orient: displayPref.orient });
    }
  }
  async function copyLink() {
    const ok = await copy(`${location.origin}/app/${appId}`);
    toast(ok ? 'Link copied. Anyone who opens it gets their own phone.' : 'Could not copy the link');
  }
  $('deviceBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('deviceMenu');
    menu.hidden = !menu.hidden;
    $('deviceBtn').setAttribute('aria-expanded', String(!menu.hidden));
  });
  document.addEventListener('click', (e) => {
    // The path as it was when clicked: a Screen choice re-renders the menu, so the clicked button is no longer in
    // the page by now and closest() would wrongly see an outside click.
    if (!e.composedPath().some((n) => n.id === 'device')) closeDeviceMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || $('deviceMenu').hidden) return;
    e.stopPropagation(); // Esc closes the menu here; it must not also press Back on the phone
    closeDeviceMenu();
  }, true);
  renderDevice();
  let switchingKind = false;
  async function chooseKind(kind) {
    closeDeviceMenu();
    if (switchingKind) return; // the phone being started keeps the kind it was asked for; the saved choice must match it
    prefs.set(PHONE_KEY, kind);
    try {
      sessionStorage.setItem(PICKED_KEY, kind);
    } catch {}
    if (kind === phoneNow) return;
    switchingKind = true; // a second click while the first is switching must not start a second phone
    toast(`Starting a ${kindName(kind).toLowerCase()} phone with your app…`);
    try {
      if (sessionId) await api(`/api/sessions/${sessionId}`, { method: 'DELETE' }).catch(() => {});
      await startNew();
    } finally {
      switchingKind = false;
    }
  }

  // ---------- two-phone page: the app name switches this phone to another app ----------
  if (embed) {
    const idBox = document.querySelector('.app-id');
    idBox.classList.add('app-switch');
    idBox.tabIndex = 0;
    idBox.title = 'Show another app on this phone';
    idBox.insertAdjacentHTML('beforeend', '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>');
    const appMenu = el('div', { class: 'menu kind-menu app-menu', role: 'menu', 'aria-label': 'App on this phone' });
    appMenu.hidden = true;
    idBox.append(appMenu);
    let filled = false;
    const fill = async () => {
      const ids = [...new Set([appId, ...Handset.library.all().map((a) => a.id)])].slice(0, 200);
      let apps = [];
      try {
        apps = (await api(`/api/apps?ids=${ids.map(encodeURIComponent).join(',')}`)).apps || [];
      } catch {
        filled = false; // try again next time the menu opens
      }
      appMenu.replaceChildren(
        el('p', { class: 'menu-label' }, 'Show on this phone'),
        ...apps.map((a) => {
          const item = el(
            'button',
            { class: `kind-item${a.id === appId ? ' is-current' : ''}`, type: 'button', role: 'menuitemradio', 'aria-checked': String(a.id === appId), onclick: () => switchApp(a.id) },
            icon(a, 28),
            el('span', { class: 'kind-text' }, el('strong', {}, a.name || a.id)),
          );
          item.insertAdjacentHTML('beforeend', KIND_CHECK);
          return item;
        }),
      );
    };
    const toggle = (e) => {
      if (e.target.closest('.app-menu')) return;
      e.stopPropagation();
      appMenu.hidden = !appMenu.hidden;
      if (!appMenu.hidden && !filled) {
        filled = true;
        fill();
      }
    };
    idBox.addEventListener('click', toggle);
    idBox.addEventListener('keydown', (e) => {
      if (e.target.closest('.app-menu')) return; // Enter/Space on an app in the menu: let that button act
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggle(e);
      }
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.app-switch')) appMenu.hidden = true;
    });
    // Esc closes this list; it must not also press Back on the phone.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || appMenu.hidden) return;
      e.stopPropagation();
      appMenu.hidden = true;
    }, true);
    async function switchApp(id) {
      appMenu.hidden = true;
      if (id === appId) return;
      if (sessionId) await api(`/api/sessions/${sessionId}`, { method: 'DELETE' }).catch(() => {}); // free its memory now
      sessionStorage.removeItem(storeKey);
      const q = new URLSearchParams({ embed: '1', slot });
      if (slot === '2' && !sessionStorage.getItem(`handset.session.${id}.2`)) q.set('new', '1');
      try {
        parent.postMessage({ type: 'duo-app', slot, app: id }, location.origin);
      } catch {}
      location.href = `/app/${encodeURIComponent(id)}?${q}`;
    }
  }

  // A new or ended phone has no sign-in running and no account signed in.
  function forgetSignIn() {
    pendingSignIn = null; // a queued sign-in belongs to the phone it was asked for, never the next one
    if (!login && !manual && !currentAccount) return;
    login = null;
    manual = null;
    currentAccount = null;
    renderAccounts();
    renderAssist();
  }

  let startingNew = false;
  async function startNew() {
    if (startingNew) return; // two quick clicks must not start two phones
    startingNew = true;
    try {
      await startNewOnce();
    } finally {
      startingNew = false;
    }
  }

  async function startNewOnce() {
    sessionStorage.removeItem(storeKey);
    freshPhone = true;
    forgetSignIn();
    if (ws) {
      ws.onclose = null;
      ws.close();
      ws = null; // so late messages or a waiting reconnect from the old phone are ignored while the new one starts
    }
    retries = 0;
    video.reset();
    warnedMinute = false;
    expiresAt = null;
    setState('connecting', { message: '', error: false });
    try {
      sessionId = await sessionWithRetry();
      if (inUse) inUse.refresh();
      connect();
    } catch (e) {
      setState('ended', { message: e.message, error: true });
    }
  }

  function connect() {
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
    video.reset();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    streamMax = wantedSize();
    const sock = new WebSocket(`${proto}://${location.host}/ws/sessions/${sessionId}?max=${streamMax}`);
    ws = sock;
    sock.binaryType = 'arraybuffer';
    sock.onopen = () => {
      retries = 0;
      if (document.hidden) send({ t: 'visibility', hidden: true });
    };
    sock.onmessage = (e) => {
      if (ws !== sock) return; // a late message from a connection that was already replaced
      if (typeof e.data !== 'string') {
        const view = new DataView(e.data);
        video.push(view.getUint8(0), Number(view.getBigUint64(1)), new Uint8Array(e.data, 9));
        return;
      }
      const msg = JSON.parse(e.data);
      if (msg.type === 'status') {
        expiresAt = msg.expiresAt;
        if (msg.state === 'ended') {
          sessionStorage.removeItem(storeKey);
          video.reset();
          forgetSignIn(); // a sign-in that was running must not carry over to the next phone
          if (msg.close) leaveSession();
        }
        const was = state;
        setState(msg.state, msg);
        if (inUse && msg.state !== was) inUse.refresh(); // the list's line for this phone (starting, running, ended)
        onPhoneStatus(msg);
        expectApplied(msg.display);
        // A phone that just became ready (not one we only reconnected to): give it the chosen screen.
        if (msg.state === 'running' && !['running', 'reconnecting', 'replaced'].includes(was)) applyDisplay();
        if ((msg.account || null) !== currentAccount) {
          currentAccount = msg.account || null;
          renderAccounts();
        }
      } else if (msg.type === 'size') {
        size = { w: msg.w, h: msg.h };
        videoShape(msg.w, msg.h);
        layout();
        renderDevice();
      } else if (msg.type === 'clipboard') {
        copy(msg.text).then((ok) => ok && toast('Copied from the phone to your clipboard'));
      } else if (msg.type === 'notice') {
        login = null;
        currentAccount = null;
        video.reset();
        toast(msg.text, 6000);
        renderAccounts();
      } else if (msg.type === 'info') {
        if (msg.kept && expect) {
          clearTimeout(expectTimer);
          giveUp(); // the app keeps its own orientation: the frame goes back to the shape the video really has
        }
        toast(msg.text, 8000);
      } else if (msg.type === 'login') {
        if (msg.state === 'cancelled') {
          login = null; // stopped (here, or in another tab showing this phone)
        } else if (msg.state === 'handover') {
          // The rest is for the person to type (a one-time code, or a password this account has not saved).
          login = null;
          currentAccount = null;
          toast(msg.message, 9000);
        } else if (msg.state === 'done') {
          login = null;
          currentAccount = msg.id;
          const took = msg.seconds ? ` in ${msg.seconds.toFixed(1)} s` : '';
          toast(msg.message || `${msg.restored ? 'Switched to' : 'Signed in as'} ${msg.label}${took}`, msg.message ? 7000 : 2600);
        } else {
          const startedAt = login && login.id === msg.id && login.startedAt ? login.startedAt : Date.now();
          login = { ...msg, startedAt };
          if (msg.state === 'working') currentAccount = null;
        }
        render();
        renderAccounts();
      } else if (msg.type === 'pong') {
        rtt = Math.round(performance.now() - msg.t);
      } else if (msg.type === 'replaced') {
        setState('replaced');
      }
    };
    sock.onclose = async (e) => {
      if (ws !== sock) return;
      if (e.code === 4000) return setState('replaced');
      if (state === 'ended' || e.code === 4001) return;
      retries++;
      if (retries > 3) {
        try {
          const { session } = await api(`/api/sessions/${sessionId}`);
          if (ws !== sock) return;
          if (session.state === 'ended') {
            setState('ended', session);
            if (session.close) leaveSession();
            return;
          }
        } catch (err) {
          if (ws !== sock) return;
          if (err.status === 404) {
            sessionStorage.removeItem(storeKey);
            return setState('ended', { message: 'This session is over.', error: false });
          }
        }
        if (ws !== sock) return; // refreshed or replaced while the check was running
      }
      setState('reconnecting');
      setTimeout(() => ws === sock && connect(), Math.min(8000, 400 * 2 ** Math.min(retries, 5)));
    };
  }

  setInterval(() => send({ t: 'ping', t0: Math.round(performance.now()) }), 3000);
  setInterval(() => login && login.state === 'working' && state === 'running' && !document.hidden && render(), 200); // live sign-in timer

  // ======================================================================
  // Input: pointer -> touch, wheel -> scroll, keyboard -> text/keys
  // ======================================================================
  const live = () => ws && ws.readyState === 1 && ['installing', 'launching', 'running'].includes(state);
  const clamp = (v) => Math.max(0, Math.min(1, v));
  // Where the picture is inside the canvas box: all of it, except while the frame has already taken a newly picked
  // shape and the video has not (object-fit: contain leaves bars around the picture then).
  function picture() {
    const r = canvas.getBoundingClientRect();
    if (!canvas.width || !canvas.height || !r.width || !r.height) return r;
    const s = Math.min(r.width / canvas.width, r.height / canvas.height);
    const w = canvas.width * s;
    const h = canvas.height * s;
    return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
  }
  function point(e) {
    const r = picture();
    return [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
  }
  const fingers = new Map();
  let pinch = null;
  const PINCH_FINGER = 9;

  function freeFinger() {
    const used = new Set(fingers.values());
    for (let i = 0; i < PINCH_FINGER; i++) if (!used.has(i)) return i;
    return -1;
  }
  const touch = (a, p, x, y, pr) => send({ t: 'touch', a, p, x: +x.toFixed(5), y: +y.toFixed(5), ...(pr !== undefined ? { pr } : {}) });

  canvas.addEventListener('pointerdown', (e) => {
    if (!live()) return;
    if (e.pointerType === 'mouse' && e.button !== 0) {
      e.preventDefault();
      if (e.button === 2) send({ t: 'nav', k: 'back' });
      if (e.button === 1) send({ t: 'nav', k: 'home' });
      return;
    }
    e.preventDefault();
    canvas.focus({ preventScroll: true });
    const f = freeFinger();
    if (f < 0) return;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {} // the pointer may already be gone; the touch still works
    fingers.set(e.pointerId, f);
    const [x, y] = point(e);
    touch(0, f, x, y, e.pointerType === 'pen' ? e.pressure : undefined);
    if (e.pointerType === 'mouse' && (e.ctrlKey || e.metaKey)) {
      pinch = e.pointerId;
      touch(0, PINCH_FINGER, 1 - x, 1 - y);
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    const f = fingers.get(e.pointerId);
    if (f === undefined) return;
    const [x, y] = point(e);
    touch(2, f, x, y, e.pointerType === 'pen' ? e.pressure : undefined);
    if (pinch === e.pointerId) touch(2, PINCH_FINGER, 1 - x, 1 - y);
  });
  function lift(e, cancel) {
    const f = fingers.get(e.pointerId);
    if (f === undefined) return;
    fingers.delete(e.pointerId);
    const [x, y] = point(e);
    touch(cancel ? 3 : 1, f, x, y);
    if (pinch === e.pointerId) {
      touch(cancel ? 3 : 1, PINCH_FINGER, 1 - x, 1 - y);
      pinch = null;
    }
  }
  canvas.addEventListener('pointerup', (e) => lift(e, false));
  canvas.addEventListener('pointercancel', (e) => lift(e, true));
  canvas.addEventListener('lostpointercapture', (e) => lift(e, false));
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('auxclick', (e) => e.preventDefault());
  canvas.addEventListener('mousedown', (e) => e.button === 1 && e.preventDefault());

  // Mouse wheel and trackpad scrolling drive a virtual finger that drags the screen. Android then scrolls the way
  // it does under a real finger: smoothly, pixel by pixel, instead of jumping one "scroll step" per wheel notch.
  // Wheel notches glide over ~150 ms; trackpad movement is followed 1:1. The finger only goes down after a few
  // pixels of movement (a tiny nudge must never become a tap) and lifts once scrolling stops, almost at rest, so
  // the page stops where the wheel left it. A long scroll re-grips the screen like a person flicking again.
  const glide = {
    on: false,
    f: -1,
    sx: 0, sy: 0, // where the finger went down (0..1 of the screen)
    tx: 0, ty: 0, // where it should be, relative to that point
    cx: 0, cy: 0, // where it is now
    px: 0, py: 0, // movement gathered before the finger goes down
    ox: 0.5, oy: 0.5, // pointer position
    ease: 1,
    lastInput: 0,
    raf: 0,

    add(e) {
      const r = picture();
      if (!r.height) return;
      const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? r.height * 0.85 : 1;
      // Wheel down moves the content up, which is a finger moving up.
      const dx = (-e.deltaX * unit) / r.width;
      const dy = (-e.deltaY * unit) / r.height;
      [this.ox, this.oy] = point(e);
      // Notched wheels send big steps (~100 px): glide them. Trackpads send many small ones: follow directly.
      this.ease = Math.abs(e.deltaY * unit) >= 50 || Math.abs(e.deltaX * unit) >= 50 ? 0.28 : 1;
      this.lastInput = performance.now();
      if (!this.on) {
        this.px += dx;
        this.py += dy;
        if (Math.hypot(this.px * r.width, this.py * r.height) < 10) return void this.schedule();
        if (!this.begin(this.px, this.py)) {
          this.px = this.py = 0;
          return;
        }
        this.tx += this.px;
        this.ty += this.py;
        this.px = this.py = 0;
      } else {
        this.tx += dx;
        this.ty += dy;
      }
      this.schedule();
    },

    // Put the finger down under the pointer, unless that leaves too little room to move in this direction.
    begin(dx, dy) {
      if (fingers.size) return false; // a real finger or mouse drag is in progress
      const f = freeFinger();
      if (f < 0) return false;
      const room = (p, d) => (d < 0 ? p - 0.03 : 0.97 - p);
      this.sx = room(this.ox, dx) >= 0.35 || Math.abs(dx) < 1e-6 ? Math.min(0.95, Math.max(0.05, this.ox)) : dx < 0 ? 0.7 : 0.3;
      this.sy = room(this.oy, dy) >= 0.35 || Math.abs(dy) < 1e-6 ? Math.min(0.95, Math.max(0.05, this.oy)) : dy < 0 ? 0.72 : 0.28;
      this.f = f;
      this.on = true;
      this.tx = this.ty = this.cx = this.cy = 0;
      fingers.set('glide', f);
      touch(0, f, this.sx, this.sy);
      return true;
    },

    end() {
      if (!this.on) return;
      touch(1, this.f, this.sx + this.cx, this.sy + this.cy);
      fingers.delete('glide');
      this.on = false;
    },

    schedule() {
      if (!this.raf) this.raf = requestAnimationFrame(() => this.step());
    },

    step() {
      this.raf = 0;
      const idle = performance.now() - this.lastInput;
      if (!this.on) {
        // Movement too small to start a drag: forget it once the wheel has been still for a moment.
        if (idle > 150) this.px = this.py = 0;
        else this.schedule();
        return;
      }
      this.cx += (this.tx - this.cx) * this.ease;
      this.cy += (this.ty - this.cy) * this.ease;
      if (Math.abs(this.tx - this.cx) < 0.0005) this.cx = this.tx;
      if (Math.abs(this.ty - this.cy) < 0.0005) this.cy = this.ty;
      let x = this.sx + this.cx;
      let y = this.sy + this.cy;
      // Out of room: lift and put the finger down again, carrying over the distance still to go.
      if (x < 0.02 || x > 0.98 || y < 0.02 || y > 0.98) {
        const restX = this.tx - this.cx;
        const restY = this.ty - this.cy;
        this.cx = Math.max(0.02, Math.min(0.98, x)) - this.sx;
        this.cy = Math.max(0.02, Math.min(0.98, y)) - this.sy;
        this.end();
        if (this.begin(restX, restY)) {
          this.tx = restX;
          this.ty = restY;
          this.schedule();
        }
        return;
      }
      touch(2, this.f, x, y);
      const settled = this.cx === this.tx && this.cy === this.ty;
      if (settled && idle > 90) return this.end();
      this.schedule();
    },
  };
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      if (!live()) return;
      glide.add(e);
    },
    { passive: false },
  );
  // A real touch or click takes over from a wheel glide.
  canvas.addEventListener('pointerdown', () => glide.end(), true);

  const KEYS = {
    Backspace: 67, Delete: 112, Enter: 66, Tab: 61, Escape: 4,
    ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
    Home: 122, End: 123, PageUp: 92, PageDown: 93,
  };
  const CTRL_KEYS = { a: 29, c: 31, x: 52, z: 54, y: 53 };
  const PAGE_KEYS = new Set(['Tab', 'Enter', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
  const META_CTRL = 0x3000;
  const META_SHIFT = 0x41;

  document.addEventListener('keydown', (e) => {
    if (!live() || e.isComposing || $('acctDialog').open || (login && login.state === 'working')) return;
    const t = e.target;
    if (t.closest && t.closest('input, textarea, [contenteditable]')) return;
    // In the header, a menu or the app list below, Tab, arrows, Enter and Space work the page, so it can be used from
    // the keyboard. Letters still go to the phone; so does everything else (the screen, the tools, the accounts).
    if (t.closest && t.closest('.bar, .menu, .library') && PAGE_KEYS.has(e.key)) return;
    if (t.closest && t.closest('button, a') && (e.key === 'Enter' || e.key === ' ')) return;
    // AltGr (Ctrl+Alt on Windows) types characters such as @ € { [ \ ~ on many keyboard layouts: that is text.
    const altGr = (e.getModifierState && e.getModifierState('AltGraph')) || (e.ctrlKey && e.altKey && e.key.length === 1);
    if (altGr) {
      if (e.key.length === 1) {
        e.preventDefault();
        send({ t: 'text', s: e.key });
      }
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const k = e.key.toLowerCase();
      if (CTRL_KEYS[k] && !e.altKey) {
        e.preventDefault();
        send({ t: 'key', k: CTRL_KEYS[k], m: META_CTRL });
      }
      return; // Ctrl+V arrives as a paste event; other shortcuts stay with the browser.
    }
    if (KEYS[e.key] !== undefined) {
      e.preventDefault();
      send({ t: 'key', k: KEYS[e.key], m: e.shiftKey ? META_SHIFT : 0 });
      return;
    }
    if (e.key.length === 1 && !e.altKey) {
      e.preventDefault();
      send({ t: 'text', s: e.key });
    }
  });
  window.addEventListener('paste', (e) => {
    if (!live() || $('acctDialog').open || (e.target.closest && e.target.closest('input, textarea, [contenteditable]'))) return;
    const text = e.clipboardData && e.clipboardData.getData('text');
    if (!text) return;
    e.preventDefault();
    send({ t: 'clip', s: text, paste: true });
  });

  // ======================================================================
  // Controls
  // ======================================================================
  document.querySelectorAll('[data-nav]').forEach((b) =>
    b.addEventListener('click', () => {
      send({ t: 'nav', k: b.dataset.nav });
      canvas.focus({ preventScroll: true });
    }),
  );
  $('restartBtn').addEventListener('click', () => (live() ? send({ t: 'app', k: 'restart' }) : toast('The phone is not connected right now.')));
  $('clearBtn').addEventListener('click', () => {
    if (!live()) return toast('The phone is not connected right now.');
    if (confirm(`Clear all data for ${app ? app.name : 'this app'} and open it again? You will be signed out of it.`)) send({ t: 'app', k: 'clear' });
  });
  // Refresh the screen: connect to the same phone again, which restarts its video. For a picture that went black or
  // stopped moving; the phone, the app and what is on it stay exactly as they are (unlike reloading the page).
  let refreshedAt = 0;
  $('refreshBtn').addEventListener('click', () => {
    // Not while a new phone is being set up: sessionId is still the old phone's then.
    if (!sessionId || sessionOver || state === 'ended' || state === 'connecting' || Date.now() - refreshedAt < 1500) return;
    refreshedAt = Date.now();
    retries = 0;
    connect();
    toast('Refreshing the screen…', 1800);
  });
  // Android blacks out screens an app marks as secure (sign-in, PIN and OTP screens) in a screenshot, while the live
  // picture shows them (see vendor/scrcpy-server-v5.0.1-secure). So when the phone hands back an all-black picture and
  // the live picture is not black, the live picture is saved instead (at the size it is streamed in).
  const darkness = (src, w, h) => {
    const c = document.createElement('canvas');
    c.width = 24;
    c.height = 48;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(src, 0, 0, w, h, 0, 0, c.width, c.height);
    const px = g.getImageData(0, 0, c.width, c.height).data;
    let max = 0;
    for (let i = 0; i < px.length; i += 4) max = Math.max(max, px[i], px[i + 1], px[i + 2]);
    return max;
  };
  async function secureFallback(blob) {
    try {
      if (!canvas.width || !canvas.height) return blob;
      const bmp = await createImageBitmap(blob);
      const shotIsBlack = darkness(bmp, bmp.width, bmp.height) < 12;
      bmp.close();
      if (!shotIsBlack || darkness(canvas, canvas.width, canvas.height) < 12) return blob;
      return (await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))) || blob;
    } catch {
      return blob;
    }
  }
  // A screenshot is saved as a file and copied to the clipboard, ready to paste into a chat or a bug report.
  $('shotBtn').addEventListener('click', async () => {
    if (!live()) return;
    const resP = fetch(`/api/sessions/${sessionId}/screenshot`).then((r) => {
      if (!r.ok) throw new Error('no screenshot');
      return r;
    });
    const blobP = resP
      .then((r) => r.clone().blob())
      .then((b) => (b.type === 'image/png' ? b : new Blob([b], { type: 'image/png' })))
      .then(secureFallback);
    // Handed to the clipboard right away, still inside the click (browsers only allow writing during one), with the
    // picture following when it arrives.
    let copiedP = Promise.resolve(false);
    try {
      if (navigator.clipboard && window.ClipboardItem) copiedP = navigator.clipboard.write([new ClipboardItem({ 'image/png': blobP })]).then(() => true, () => false);
    } catch {}
    try {
      const res = await resP;
      const blob = await blobP;
      const name = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/);
      const link = el('a', { href: URL.createObjectURL(blob), download: name ? name[1] : 'screenshot.png' });
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
      toast((await copiedP) ? 'Screenshot copied to the clipboard. Also saved to your downloads.' : 'Screenshot saved to your downloads. It could not be copied to the clipboard.');
    } catch {
      toast('Could not take a screenshot');
    }
  });
  $('fullBtn').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else stage.requestFullscreen().catch(() => toast('Full screen is not available here'));
  });
  // Ending a phone loses everything on it, so the first click only asks: "Click again to end" (for 3 seconds).
  let endArmed = 0;
  const disarmEnd = () => {
    clearTimeout(endArmed);
    endArmed = 0;
    $('endBtn').classList.remove('is-armed');
    $('endBtn').textContent = 'End session';
  };
  $('endBtn').addEventListener('click', async () => {
    if (!sessionId) return;
    if (!endArmed) {
      endArmed = setTimeout(disarmEnd, 3000);
      $('endBtn').classList.add('is-armed');
      $('endBtn').textContent = 'Click again to end';
      return;
    }
    disarmEnd();
    await api(`/api/sessions/${sessionId}`, { method: 'DELETE' }).catch(() => {});
    sessionStorage.removeItem(storeKey);
  });

  // ======================================================================
  // Accounts: one-click "Sign in as" (a panel beside the phone, or a dropdown on small screens)
  // ======================================================================
  const ownerKey = () => Handset.library.ownerKey(appId);
  // The uploader's browser, or anyone on the PC this runs on (the server says so in app.canManage).
  const canManage = () => Boolean(ownerKey() || (app && app.canManage));
  const acctMenu = $('acctMenu');
  let currentAccount = null; // id of the account the phone is signed in as
  let manual = null; // account being typed in by hand: { id, name, username, hasPassword, extras }

  const ICON_GO = '<svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
  const ICON_CHECK = '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  const ICON_X = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  const ICON_GRIP = '<svg viewBox="0 0 10 18"><circle cx="2.5" cy="3" r="1.5"/><circle cx="7.5" cy="3" r="1.5"/><circle cx="2.5" cy="9" r="1.5"/><circle cx="7.5" cy="9" r="1.5"/><circle cx="2.5" cy="15" r="1.5"/><circle cx="7.5" cy="15" r="1.5"/></svg>';
  function grip() {
    const g = el('span', { class: 'acct-grip', 'aria-hidden': 'true' });
    g.innerHTML = ICON_GRIP;
    return g;
  }
  const ICON_EYE ='<svg viewBox="0 0 24 24"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/></svg>';

  function initials(s) {
    const parts = String(s).replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts[0][0] + (parts[1] ? parts[1][0] : parts[0].slice(1, 2))).toUpperCase();
  }
  function hue(s) {
    let h = 0;
    for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) | 0;
    return [18, 32, 145, 168, 200, 225, 262, 330][Math.abs(h) % 8];
  }
  const findAccount = (id) => ((app && app.accounts) || []).find((a) => a.id === id);

  function signInAs(id) {
    const account = findAccount(id);
    if (!account) return;
    closeMenu();
    manual = null;
    if (state !== 'running' || !video.gotFrame) {
      // Still installing or opening: remembered, and started by itself as soon as the app is on screen.
      if (['ended', 'missing', 'unsupported'].includes(state)) return toast('This phone is no longer running. Start a new one to sign in.');
      pendingSignIn = id;
      return toast(`${account.name} will sign in as soon as ${app ? app.name : 'the app'} opens.`, 6000);
    }
    pendingSignIn = null;
    login = { id, label: account.name, state: 'working', step: 'Starting', startedAt: Date.now() };
    render();
    renderAccounts();
    send({ t: 'login', a: id });
  }

  function accountRow(a) {
    const busy = Boolean(login && login.state === 'working');
    const isBusy = busy && login.id === a.id;
    const isCurrent = !busy && currentAccount === a.id;
    const stateEl = el('span', { class: 'acct-state' });
    if (isBusy) stateEl.append(el('span', { class: 'spin' }), 'Signing in');
    else if (isCurrent) stateEl.innerHTML = ICON_CHECK;
    else stateEl.innerHTML = `<span class="go">${ICON_GO}</span>`;
    return el(
      'button',
      {
        class: `acct-row${isCurrent ? ' is-current' : ''}${isBusy ? ' is-busy' : ''}`,
        type: 'button',
        disabled: busy || undefined,
        title: isCurrent ? `Signed in as ${a.name}. Click to sign in again.` : `Sign in as ${a.name}`,
        onclick: () => !justDragged && signInAs(a.id), // the click that ends a drag is not a sign-in
        'data-id': a.id,
      },
      canManage() ? grip() : null,
      el('span', { class: 'avatar', style: { background: `hsl(${hue(a.username || a.name)} 40% 40%)` } }, initials(a.name)),
      el(
        'span',
        { class: 'acct-text' },
        el('strong', {}, a.name),
        a.username && a.username !== a.name ? el('span', {}, a.username) : null,
        isCurrent ? el('span', { class: 'acct-now' }, 'Signed in') : null,
      ),
      stateEl,
    );
  }

  function accountsContent() {
    const accounts = (app && app.accounts) || [];
    const tools = () =>
      el(
        'div',
        { class: 'accounts-tools' },
        accounts.length ? el('button', { class: 'link-btn accounts-manage', type: 'button', onclick: () => openEditor() }, 'Manage accounts') : null,
        accounts.length ? el('button', { class: 'link-btn', type: 'button', onclick: () => exportSaved() }, 'Export') : null,
        el('button', { class: 'link-btn', type: 'button', onclick: () => $('acctImportFile').click() }, 'Import'),
      );
    if (!accounts.length) {
      return [
        el(
          'div',
          { class: 'accounts-empty' },
          el('p', {}, 'Save a login for each role of this app, then switch between them here with one click.'),
          el('button', { class: 'btn btn-ink', type: 'button', onclick: () => openEditor() }, 'Add accounts'),
          canManage() ? tools() : null,
        ),
      ];
    }
    const add = el('button', { class: 'acct-add', type: 'button', onclick: () => addAccount() }, el('span', { class: 'acct-add-icon', 'aria-hidden': 'true' }, '+'), 'Add account');
    const nodes = [el('div', { class: 'accounts-list' }, ...accounts.map(accountRow), add)];
    if (canManage()) nodes.push(tools());
    return nodes;
  }

  // ---------- reorder by dragging (or Alt+Up / Alt+Down), for people who can manage accounts ----------
  let justDragged = false;

  function moveAccount(from, to) {
    const list = app.accounts;
    if (from === to || from < 0 || to < 0 || to >= list.length) return;
    const before = list.slice();
    list.splice(to, 0, list.splice(from, 1)[0]);
    renderAccounts();
    saveOrder(list.map((a) => a.id), before);
  }

  // Saving sends the full list in the new order; account ids stay the same, so saved sign-ins are kept.
  // Saves run one after another, and only the newest order is applied, so two quick moves cannot land in the wrong
  // order or undo each other.
  let orderQueue = Promise.resolve();
  let orderSeq = 0;
  function saveOrder(ids, before) {
    const mine = ++orderSeq;
    orderQueue = orderQueue.then(() => (mine === orderSeq ? saveOrderNow(ids, before, mine) : null));
    return orderQueue;
  }
  async function saveOrderNow(ids, before, mine) {
    const headers = { 'X-Owner-Key': ownerKey() || '' };
    try {
      const { accounts } = await api(`/api/apps/${appId}/accounts`, { headers });
      const byId = new Map(accounts.map((a) => [a.id, a]));
      const ordered = [...ids.map((id) => byId.get(id)).filter(Boolean), ...accounts.filter((a) => !ids.includes(a.id))];
      const res = await api(`/api/apps/${appId}/accounts`, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ accounts: ordered }),
      });
      app.accounts = res.accounts;
      renderAccounts();
      editorCache = null;
      prefetchEditor();
    } catch (e) {
      if (mine !== orderSeq) return; // a newer move is on its way and will save the whole order
      app.accounts = before;
      renderAccounts();
      toast(`Could not save the new order: ${e.message}`);
    }
  }

  function sortable(container) {
    container.addEventListener('pointerdown', (e) => {
      const row = e.target.closest('.acct-row');
      if (!row || e.button !== 0 || e.pointerType === 'touch' || row.disabled || !canManage()) return;
      const listEl = row.parentElement;
      const rows = [...listEl.querySelectorAll('.acct-row')];
      const from = rows.indexOf(row);
      if (rows.length < 2 || from < 0) return;
      const startY = e.clientY;
      let rects = null;
      let to = from;
      const update = (ev) => {
        let dy = ev.clientY - startY;
        if (!rects) {
          if (Math.abs(dy) < 6) return; // a click, not a drag
          rects = rows.map((r) => r.getBoundingClientRect());
          row.setPointerCapture(e.pointerId);
          listEl.classList.add('is-sorting');
          row.classList.add('is-dragging');
        }
        const r = rects[from];
        dy = Math.max(rects[0].top - r.top, Math.min(rects[rects.length - 1].bottom - r.bottom, dy));
        const center = r.top + r.height / 2 + dy;
        to = rects.filter((q, i) => i !== from && q.top + q.height / 2 < center).length;
        const gap = rects.length > 1 ? Math.max(0, rects[1].top - rects[0].bottom) : 8;
        const shift = r.height + gap;
        row.style.transform = `translateY(${dy}px)`;
        rows.forEach((other, i) => {
          if (i === from) return;
          const y = from < to && i > from && i <= to ? -shift : to < from && i >= to && i < from ? shift : 0;
          other.style.transform = y ? `translateY(${y}px)` : '';
        });
      };
      const finish = (ev, cancel = false) => {
        window.removeEventListener('pointermove', update);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKey, true);
        if (!rects) return;
        justDragged = true;
        setTimeout(() => (justDragged = false), 0);
        listEl.classList.remove('is-sorting');
        row.classList.remove('is-dragging');
        rows.forEach((r) => (r.style.transform = ''));
        if (!cancel) setTimeout(() => moveAccount(from, to), 0); // after the browser's closing click
      };
      const onUp = (ev) => finish(ev);
      const onCancel = (ev) => finish(ev, true);
      const onKey = (ev) => {
        if (ev.key !== 'Escape') return;
        ev.stopPropagation();
        finish(ev, true);
      };
      window.addEventListener('pointermove', update);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKey, true);
    });
    // The click that ends a drag must not sign in.
    container.addEventListener('click', (e) => {
      if (!justDragged) return;
      e.stopPropagation();
      e.preventDefault();
    }, true);
    container.addEventListener('keydown', (e) => {
      const row = e.target.closest && e.target.closest('.acct-row');
      if (!row || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || !canManage() || row.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      const from = app.accounts.findIndex((a) => a.id === row.dataset.id);
      const to = from + (e.key === 'ArrowUp' ? -1 : 1);
      if (to < 0 || to >= app.accounts.length) return;
      moveAccount(from, to);
      const moved = container.querySelector(`.acct-row[data-id="${CSS.escape(row.dataset.id)}"]`);
      if (moved) moved.focus();
    });
  }
  sortable($('accountsList'));
  sortable(acctMenu);

  function addAccount() {
    if (canManage()) return openEditor({ add: true });
    closeMenu();
    toast('Accounts can be added on the computer this runs on, or in the browser this app was uploaded from.', 7000);
  }

  function renderAccounts() {
    const accounts = (app && app.accounts) || [];
    const show = accounts.length > 0 || canManage();
    const wasShown = !$('accounts').hidden;
    $('accounts').hidden = !show;
    $('acct').hidden = !show;
    $('accountsList').replaceChildren(...accountsContent());
    acctMenu.replaceChildren(...accountsContent());
    const cur = findAccount(currentAccount);
    $('acctBtnLabel').textContent = cur ? cur.name : accounts.length ? 'Switch account' : 'Add accounts';
    renderAssist();
    if (wasShown !== show) layout();
  }

  // Signing in by hand: a small bar under the phone that types saved values into the focused field.
  function renderAssist() {
    const bar = $('assist');
    const a = manual && findAccount(manual.id);
    bar.hidden = !a;
    if (!a) return;
    const typeBtn = (label, which) =>
      el('button', {
        class: 'btn btn-ghost',
        type: 'button',
        onclick: () => {
          send({ t: 'type', a: a.id, f: which });
          canvas.focus({ preventScroll: true });
        },
      }, label);
    bar.replaceChildren(
      el('span', { class: 'assist-text' }, `Tap a field on the phone, then type ${a.name}’s`),
      ...(a.extras || []).map((label, i) => typeBtn(label, `extra:${i}`)),
      a.username ? typeBtn('Username', 'username') : null,
      a.hasPassword ? typeBtn('Password', 'password') : null,
      el('button', { class: 'btn btn-quiet', type: 'button', onclick: () => { manual = null; renderAssist(); } }, 'Done'),
    );
  }

  function closeMenu() {
    acctMenu.hidden = true;
    $('acctBtn').setAttribute('aria-expanded', 'false');
  }
  $('acctBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!app.accounts.length && canManage()) return openEditor();
    acctMenu.hidden = !acctMenu.hidden;
    $('acctBtn').setAttribute('aria-expanded', String(!acctMenu.hidden));
  });
  document.addEventListener('click', (e) => {
    if (!acctMenu.hidden && !e.target.closest('#acct')) closeMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !acctMenu.hidden) {
      e.stopPropagation();
      closeMenu();
    }
  }, true);

  // ---------- editor (only for the person who uploaded the app) ----------
  const dialog = $('acctDialog');
  let fieldSeq = 0;

  function input(cls, type, placeholder, value, key, extra = {}) {
    const i = el('input', { class: cls, type, placeholder, 'data-k': key, autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', ...extra });
    i.value = value || '';
    return i;
  }

  function accountEditor(a = { label: '', username: '', password: '', extras: [] }) {
    const ids = [++fieldSeq, ++fieldSeq, ++fieldSeq].map((n) => `acf${n}`);
    const name = input('in in-name', 'text', 'e.g. Admin, Front desk, Waiter', a.label, 'name', { id: ids[0] });
    const user = input('in', 'text', 'Email, phone or username', a.username, 'username', { id: ids[1] });
    const pass = input('in', 'password', 'Password', a.password, 'password', { id: ids[2], autocomplete: 'new-password' });
    const eye = el('button', { class: 'icon-btn', type: 'button', title: 'Show password', 'aria-label': 'Show password' });
    eye.innerHTML = ICON_EYE;
    eye.addEventListener('click', () => {
      pass.type = pass.type === 'password' ? 'text' : 'password';
      eye.title = pass.type === 'password' ? 'Show password' : 'Hide password';
    });

    const note = el('p', { class: 'extras-note' }, 'Typed before the username, for apps that first ask for something like an organisation code.');
    const extras = el('div', { class: 'extras' }, note);
    const sync = () => (note.hidden = !extras.querySelector('.extra-row'));
    const addExtra = (e = { label: '', value: '' }) => {
      const remove = el('button', { class: 'icon-btn', type: 'button', title: 'Remove this step', 'aria-label': 'Remove this step' });
      remove.innerHTML = ICON_X;
      const row = el('div', { class: 'extra-row' }, input('in', 'text', 'e.g. Organisation code', e.label, 'xlabel'), input('in', 'text', 'Value', e.value, 'xvalue'), remove);
      remove.addEventListener('click', () => {
        row.remove();
        sync();
      });
      extras.append(row);
      sync();
      return row;
    };
    (a.extras || []).forEach(addExtra);
    sync();

    const box = el(
      'section',
      { class: 'acct-edit' },
      el('div', { class: 'acct-grid' },
        el('label', { for: ids[0] }, 'Name'), name,
        el('label', { for: ids[1] }, 'Username'), user,
        el('label', { for: ids[2] }, 'Password'), el('div', { class: 'pw' }, pass, eye)),
      extras,
      el('div', { class: 'acct-edit-foot' },
        el('button', { class: 'link-btn', type: 'button', onclick: () => addExtra().querySelector('input').focus() }, 'Add a step before the username'),
        el('button', { class: 'btn btn-quiet', type: 'button', onclick: () => box.remove() }, 'Remove')),
    );
    box.dataset.id = a.id || '';
    return box;
  }

  // `add`: start with a blank account at the end, ready to type into.
  // The saved accounts (with passwords) are fetched in the background ahead of time, so "Manage accounts" opens
  // at once. Each opening also checks for newer ones and swaps them in, unless something was already typed.
  let editorCache = null;
  let editorTouched = false;
  let editorLoaded = false; // the saved accounts are in the editor (until then, saving would drop them)
  const fetchEditorAccounts = () =>
    api(`/api/apps/${appId}/accounts`, { headers: { 'X-Owner-Key': ownerKey() || '' } }).then(({ accounts }) => (editorCache = accounts || []));
  function prefetchEditor() {
    if (canManage()) fetchEditorAccounts().catch(() => {});
  }
  $('acctForm').addEventListener('input', () => (editorTouched = true));

  function fillEditor(accounts, add) {
    const blank = add || !accounts.length ? accountEditor() : null;
    $('acctEditors').replaceChildren(...accounts.map((a) => accountEditor(a)), ...(blank ? [blank] : []));
    return blank;
  }

  async function openEditor({ add = false } = {}) {
    closeMenu();
    $('acctError').hidden = true;
    $('acctPastePanel').hidden = true; // the paste box starts closed each time
    $('acctPasteText').value = '';
    $('acctPasteError').hidden = true;
    editorTouched = false;
    const had = editorCache;
    editorLoaded = Boolean(had);
    if (had) {
      const blank = fillEditor(had, add);
      dialog.showModal();
      if (blank) blank.querySelector('[data-k="name"]').focus();
    } else {
      // Not fetched yet: open now with a short note, fill in a moment.
      $('acctEditors').replaceChildren(el('p', { class: 'sheet-loading' }, 'Loading your accounts…'));
      dialog.showModal();
    }
    let fresh;
    try {
      fresh = await fetchEditorAccounts();
    } catch (e) {
      if (!had) {
        dialog.close();
        toast(e.message);
      }
      return;
    }
    if (!dialog.open) return;
    if (!had) {
      // First load: the saved accounts go above anything added while they were loading.
      const added = [...$('acctEditors').children].filter((box) => box.querySelector('[data-k="name"]'));
      if (added.length) $('acctEditors').replaceChildren(...fresh.map((a) => accountEditor(a)), ...added);
      else {
        const blank = fillEditor(fresh, add);
        if (blank) blank.querySelector('[data-k="name"]').focus();
      }
      editorLoaded = true;
      return;
    }
    editorLoaded = true;
    if (editorTouched || JSON.stringify(had) === JSON.stringify(fresh)) return;
    const blank = fillEditor(fresh, add);
    if (blank) blank.querySelector('[data-k="name"]').focus();
  }

  $('acctAdd').addEventListener('click', () => {
    editorTouched = true; // keep what is on screen if the saved accounts arrive now
    $('acctEditors').querySelector('.sheet-loading')?.remove();
    const ed = accountEditor();
    $('acctEditors').append(ed);
    ed.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    ed.querySelector('[data-k="name"]').focus();
  });
  $('acctCancel').addEventListener('click', () => dialog.close());

  const readEditorBox = (box) => ({
    id: box.dataset.id || undefined,
    label: box.querySelector('[data-k="name"]').value.trim(),
    username: box.querySelector('[data-k="username"]').value.trim(),
    password: box.querySelector('[data-k="password"]').value,
    extras: [...box.querySelectorAll('.extra-row')]
      .map((r) => ({ label: r.querySelector('[data-k="xlabel"]').value.trim(), value: r.querySelector('[data-k="xvalue"]').value.trim() }))
      .filter((x) => x.label || x.value),
  });
  function collectEditor() {
    return [...$('acctEditors').children]
      .filter((box) => box.querySelector('[data-k="name"]')) // skip the "Loading your accounts…" note
      .map(readEditorBox)
      .filter((a) => a.label || a.username || a.password);
  }

  // Unsaved accounts: the open Accounts dialog differs from what is saved, or its paste box holds text.
  function accountsUnsaved() {
    if (!dialog.open) return false;
    if ($('acctPasteText').value.trim()) return true;
    const norm = (list) =>
      JSON.stringify((list || []).map((a) => [a.label || '', a.username || '', a.password || '', (a.extras || []).filter((x) => x.label || x.value).map((x) => [x.label || '', x.value || ''])]));
    return norm(collectEditor()) !== norm(editorCache || []);
  }
  // Closing the tab or Chrome then hands them to this PC's server, which writes them to a file in Downloads, the
  // same file Export makes. No question asked (2026-12-11). Browsers can't download anything while a tab closes,
  // but this small message to the server is let through. Text still in the paste box is included.
  addEventListener('pagehide', () => {
    if (!accountsUnsaved()) return;
    const accounts = collectEditor().map(({ id, ...a }) => a);
    const known = new Set(accounts.map((a) => a.username.toLowerCase()).filter(Boolean));
    for (const { label, username, password, extras } of parsePastedAccounts($('acctPasteText').value).accounts) {
      if (known.has(username.toLowerCase())) continue;
      known.add(username.toLowerCase());
      accounts.push({ label, username, password, extras });
    }
    if (!accounts.length) return;
    navigator.sendBeacon(`/api/apps/${appId}/accounts/backup`, new Blob([JSON.stringify({ accounts })], { type: 'application/json' }));
  });

  // ---------- export / import ----------
  function download(accounts) {
    if (!accounts.length) return toast('There are no accounts to export yet.');
    const file = { handset: 'accounts', version: 1, app: { name: app.name, package: app.package }, exportedAt: new Date().toISOString(), accounts };
    const a = el('a', {
      href: URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' })),
      download: `${app.name.replace(/[^\w.-]+/g, '-')}-accounts.json`,
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(`Exported ${accounts.length} account${accounts.length > 1 ? 's' : ''}. The file contains the passwords, so keep it private.`, 5000);
  }
  // From the dialog: export what is in the editor (including unsaved edits).
  $('acctExport').addEventListener('click', () => download(collectEditor().map(({ id, ...a }) => a)));
  // From the panel: export what is saved.
  async function exportSaved() {
    closeMenu();
    try {
      const { accounts } = await api(`/api/apps/${appId}/accounts`, { headers: { 'X-Owner-Key': ownerKey() || '' } });
      download(accounts.map(({ id, ...a }) => a));
    } catch (e) {
      toast(e.message);
    }
  }

  // Put accounts into the editor. Same username = same account: it is updated. Anything new is added. An empty
  // blank card (the dialog's starting point) makes way. Returns how many were added and updated.
  function mergeAccounts(incoming) {
    editorTouched = true; // keep this on screen if the saved accounts arrive now
    $('acctEditors').querySelector('.sheet-loading')?.remove();
    const boxes = [...$('acctEditors').children];
    const blank = boxes.length === 1 && !collectEditor().length ? boxes[0] : null;
    if (blank) blank.remove();
    let added = 0;
    let updated = 0;
    let first = null;
    for (const a of incoming) {
      const match = a.username && [...$('acctEditors').children].find((b) => b.querySelector('[data-k="username"]')?.value.trim().toLowerCase() === a.username.toLowerCase());
      // An existing account keeps what the pasted line did not say: its name when the line had no name, its extra
      // steps when the line had none, its password when the line had none. Only the given parts are updated.
      let next = a;
      if (match) {
        const old = readEditorBox(match);
        next = {
          ...a,
          id: match.dataset.id,
          label: a.unnamed || !a.label ? old.label : a.label,
          password: a.password || old.password,
          extras: a.extras && a.extras.length ? a.extras : old.extras,
        };
      }
      const ed = accountEditor(next);
      if (match) {
        match.replaceWith(ed);
        updated++;
      } else {
        $('acctEditors').append(ed);
        added++;
      }
      first = first || ed;
    }
    return { added, updated, first };
  }

  // ---------- paste a list: one account per line, "name, username, password" ----------
  // Separated by commas, tabs (rows copied from a spreadsheet) or semicolons. Everything after the username is the
  // password, so a password may contain the separator. Two values = username and password (the username is also
  // the name). A heading row like "Name, Username, Password" is skipped. Returns the accounts and the line numbers
  // that could not be read.
  function parsePastedAccounts(text) {
    const accounts = [];
    const bad = [];
    let firstLine = true;
    text.split(/\r?\n/).forEach((raw, i) => {
      const line = raw.trim();
      if (!line) return;
      const isFirst = firstLine;
      firstLine = false;
      // A tab (a row copied from a spreadsheet) wins. Otherwise whichever of ; or , comes first in the line is the
      // separator, so "Admin;admin;pa,ss" and "Admin,admin,pa;ss" both keep the whole password.
      const semi = line.indexOf(';');
      const comma = line.indexOf(',');
      const sep = line.includes('\t') ? '\t' : semi >= 0 && (comma < 0 || semi < comma) ? ';' : comma >= 0 ? ',' : null;
      if (!sep) return void bad.push(i + 1);
      const unquote = (s) => s.trim().replace(/^"(.*)"$/, '$1').trim();
      const cut1 = line.indexOf(sep);
      const cut2 = line.indexOf(sep, cut1 + 1);
      let label;
      let username;
      let password;
      let unnamed = false;
      if (cut2 >= 0) {
        label = unquote(line.slice(0, cut1));
        username = unquote(line.slice(cut1 + 1, cut2));
        password = unquote(line.slice(cut2 + 1));
      } else {
        username = unquote(line.slice(0, cut1));
        password = unquote(line.slice(cut1 + 1));
        label = username;
        unnamed = true; // no name was given: a new account is named after its username, an existing one keeps its name
      }
      if (isFirst && /name|role/i.test(label) && /user|e-?mail|login|phone/i.test(username) && /pass/i.test(password)) return; // heading row
      if (!username || !password) return void bad.push(i + 1);
      accounts.push({ label, username, password, extras: [], unnamed });
    });
    return { accounts, bad };
  }

  const pastePanel = $('acctPastePanel');
  const pasteError = (msg) => {
    $('acctPasteError').textContent = msg || '';
    $('acctPasteError').hidden = !msg;
  };
  $('acctPaste').addEventListener('click', () => {
    pastePanel.hidden = !pastePanel.hidden;
    pasteError('');
    if (!pastePanel.hidden) {
      pastePanel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      $('acctPasteText').focus();
    }
  });
  $('acctPasteCancel').addEventListener('click', () => {
    pastePanel.hidden = true;
    $('acctPasteText').value = '';
    pasteError('');
  });
  $('acctPasteAdd').addEventListener('click', () => {
    if (!editorLoaded) return pasteError('One moment: your saved accounts are still loading.');
    const { accounts, bad } = parsePastedAccounts($('acctPasteText').value);
    if (bad.length) {
      const lines = bad.length > 1 ? `Lines ${bad.slice(0, -1).join(', ')} and ${bad[bad.length - 1]} need` : `Line ${bad[0]} needs`;
      return pasteError(`${lines} a name, a username and a password, separated by commas.`);
    }
    if (!accounts.length) return pasteError('Paste at least one line: name, username, password.');
    // Count each new username once, even if the pasted text repeats it (repeats update one account, not add more).
    const known = new Set(collectEditor().map((a) => a.username.toLowerCase()).filter(Boolean));
    const fresh = new Set(accounts.map((a) => a.username.toLowerCase()).filter((u) => !known.has(u)));
    const total = collectEditor().length + fresh.size;
    if (total > 30) return pasteError(`That makes ${total} accounts; an app can have up to 30.`);
    const { added, updated, first } = mergeAccounts(accounts);
    pastePanel.hidden = true;
    $('acctPasteText').value = '';
    pasteError('');
    first?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const what = [added && `Added ${added} account${added > 1 ? 's' : ''}`, updated && `updated ${updated}`].filter(Boolean).join(', ');
    toast(`${what.charAt(0).toUpperCase() + what.slice(1)}. Check them, then press Save accounts.`, 6000);
  });

  $('acctImport').addEventListener('click', () => $('acctImportFile').click());
  $('acctImportFile').addEventListener('change', async () => {
    const f = $('acctImportFile').files[0];
    $('acctImportFile').value = '';
    if (!f) return;
    let list;
    try {
      if (f.size > 2 * 1024 * 1024) throw new Error(); // far bigger than any list of logins
      const data = JSON.parse(await f.text());
      list = Array.isArray(data) ? data : data.accounts;
      if (!Array.isArray(list)) throw new Error();
    } catch {
      return toast('That file is not an accounts export.');
    }
    const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
    const incoming = list
      .filter((a) => a && typeof a === 'object') // skip empty or broken entries instead of failing the import
      .map((a) => ({
        label: str(a.label || a.name).trim(),
        username: str(a.username).trim(),
        password: str(a.password),
        extras: (Array.isArray(a.extras) ? a.extras : []).filter((x) => x && typeof x === 'object').map((x) => ({ label: str(x.label).trim(), value: str(x.value).trim() })),
      }))
      .filter((a) => a.username || a.password);
    if (!incoming.length) return toast('No accounts found in that file.');
    closeMenu();
    // Importing from the panel: load the saved accounts into the editor first, then merge into them.
    if (!dialog.open) {
      try {
        const { accounts } = await api(`/api/apps/${appId}/accounts`, { headers: { 'X-Owner-Key': ownerKey() || '' } });
        $('acctError').hidden = true;
        $('acctEditors').replaceChildren(...(accounts.length ? accounts.map((a) => accountEditor(a)) : [accountEditor()]));
        editorLoaded = true;
      } catch (e) {
        return toast(e.message);
      }
    }
    const { added, updated } = mergeAccounts(incoming);
    if (!dialog.open) dialog.showModal();
    toast([added && `${added} added`, updated && `${updated} updated`].filter(Boolean).join(', ') + '. Saving…');
    $('acctForm').requestSubmit();
  });

  $('acctForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!editorLoaded) {
      $('acctError').textContent = 'One moment: your saved accounts are still loading.';
      $('acctError').hidden = false;
      return;
    }
    const accounts = collectEditor();
    try {
      const res = await api(`/api/apps/${appId}/accounts`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Owner-Key': ownerKey() || '' },
        body: JSON.stringify({ accounts }),
      });
      app.accounts = res.accounts;
      if (!findAccount(currentAccount)) currentAccount = null;
      renderAccounts();
      dialog.close();
      editorCache = null;
      prefetchEditor();
      toast(res.accounts.length ? `Saved ${res.accounts.length} account${res.accounts.length > 1 ? 's' : ''}` : 'Accounts removed');
    } catch (err) {
      $('acctError').textContent = err.message;
      $('acctError').hidden = false;
    }
  });

  // ======================================================================
  // Start
  // ======================================================================
  async function main() {
    layout();
    render();
    if (!window.isSecureContext) {
      return setState('unsupported', {
        message: 'This page needs a secure connection',
        sub: 'Browsers only decode video on HTTPS pages or on localhost. Open this page through an https:// address.',
      });
    }
    if (!('VideoDecoder' in window)) {
      return setState('unsupported', {
        message: 'This browser cannot show the phone',
        sub: 'Use a recent version of Chrome, Edge, Safari or Firefox.',
      });
    }
    // Start acquiring the phone and warming the video decoder right away in parallel with fetching app metadata.
    const videoP = video.init();
    const sessionP = sessionWithRetry();
    sessionP.catch(() => {});
    // This tab's own session is known (and marked Current in the phones list) as soon as the server answers, not
    // only after the decoder and the app details are ready.
    sessionP.then((id) => {
      sessionId = id;
      if (inUse) inUse.refresh();
    }, () => {});
    try {
      ({ app } = await api(`/api/apps/${appId}`));
    } catch {
      $('appName').textContent = 'App not found';
      return setState('missing');
    }
    document.title = `${app.name} · Android Emulator Online`;
    $('appIcon').replaceChildren(icon(app, 34));
    // The background takes on this app's main colour (on the two-phone page the outer page does that).
    if (!embed) Handset.appColour(app).then((c) => Handset.tint(c)).catch(() => {});
    $('appName').textContent = app.name;
    $('appMeta').replaceChildren(...[app.versionName && `Version ${app.versionName}`, app.package].filter(Boolean).map((t) => el('span', {}, t)));
    app.accounts = app.accounts || [];
    renderDevice(); // "Make default" depends on app.canManage
    renderAccounts();
    prefetchEditor();
    render();
    // History: this app goes to the top of "Your apps", which is listed below the phone (scroll down).
    Handset.library.touch(appId);
    if (!embed) Handset.loadLibrary().then((apps) => Handset.renderLibrary(apps, $('apps'), $('library'), { current: appId }));

    await videoP;
    try {
      sessionId = await sessionP;
      if (inUse) inUse.refresh();
    } catch (e) {
      return setState('ended', { message: e.message, error: true });
    }
    connect();
  }

  main();
})();
