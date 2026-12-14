// Shared helpers for both pages.

// Arrived through the page-to-page transition (the phone glides over from the last page): skip the page's own
// entrance animation so the two do not play on top of each other.
addEventListener('pagereveal', (e) => {
  if (e.viewTransition) document.documentElement.classList.add('vt');
});

// ---------- light / dark ----------
// The page's head already picked one before the first paint (saved choice, else the system setting). The switch in
// the header flips it and remembers it; the new look opens out in a circle from the switch. Other open pages of
// this site (the two-phone page's frames too) follow through the storage event.
(() => {
  const KEY = 'handset.theme';
  const root = document.documentElement;
  const light = matchMedia('(prefers-color-scheme: light)');
  const saved = () => {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  };
  const system = () => (light.matches ? 'light' : 'dark');
  function apply(theme) {
    // A stray or hand-edited saved value must not leave the page with no theme at all.
    if (theme !== 'light' && theme !== 'dark') theme = system();
    root.dataset.theme = theme;
    const bg = getComputedStyle(root).getPropertyValue('--night').trim();
    if (bg) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg);
    const btn = document.getElementById('themeBtn');
    if (btn) {
      const label = theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode';
      btn.setAttribute('aria-label', label);
      btn.title = label;
    }
  }
  function choose(theme, from) {
    try {
      localStorage.setItem(KEY, theme);
    } catch {}
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return apply(theme);
    root.classList.add('theme-vt');
    const vt = document.startViewTransition(() => apply(theme));
    vt.ready
      .then(() => {
        const r = from.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const end = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
        root.animate(
          { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${end}px at ${x}px ${y}px)`] },
          { duration: 620, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', pseudoElement: '::view-transition-new(root)' },
        );
      })
      .catch(() => {});
    vt.finished.catch(() => {}).finally(() => root.classList.remove('theme-vt'));
  }
  apply(saved() || system());
  light.addEventListener('change', () => saved() || apply(system()));
  addEventListener('storage', (e) => {
    if (e.key === KEY) apply(e.newValue || system());
    if (e.key === null) apply(system()); // storage cleared in another tab
  });
  document.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('#themeBtn');
    if (btn) choose(root.dataset.theme === 'light' ? 'dark' : 'light', btn);
  });
})();

const Handset = (() => {
  const LIB_KEY = 'handset.apps';
  const DISMISSED_KEY = 'handset.dismissed';
  const SYNCED_KEY = 'handset.dismissed.synced'; // this browser's removals were passed on to this PC's server

  // Tell this PC's server an app was removed or put back (see library.dismiss). From a shared link it is refused,
  // and this browser's own note is what counts.
  function syncRemoved(id, removed) {
    fetch(`/api/apps/${encodeURIComponent(id)}/removed`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ removed }),
    }).catch(() => {});
  }

  const library = {
    all() {
      try {
        return JSON.parse(localStorage.getItem(LIB_KEY)) || [];
      } catch {
        return [];
      }
    },
    dismissed() {
      try {
        return new Set(JSON.parse(localStorage.getItem(DISMISSED_KEY)) || []);
      } catch {
        return new Set();
      }
    },
    // Remove: the app is kept (it can be put back) but never listed again, even when it is opened again from a
    // bookmark or a phone tab reloads (2026-12-10). This PC's server remembers it too, so every browser and
    // window on this PC agrees.
    dismiss(id) {
      const set = library.dismissed();
      set.add(id);
      try {
        localStorage.setItem(DISMISSED_KEY, JSON.stringify([...set].slice(-200)));
      } catch {}
      syncRemoved(id, true);
    },
    // Put back.
    undismiss(id) {
      library.forget(id);
      syncRemoved(id, false);
    },
    // This browser's note only (an app that was deleted for good).
    forget(id) {
      const set = library.dismissed();
      if (!set.delete(id)) return;
      try {
        localStorage.setItem(DISMISSED_KEY, JSON.stringify([...set]));
      } catch {}
    },
    add(id, ownerKey) {
      library.forget(id); // a new upload has a new id; nothing to put back on the server
      const list = library.all().filter((a) => a.id !== id);
      list.unshift({ id, ownerKey, addedAt: Date.now() });
      try {
        localStorage.setItem(LIB_KEY, JSON.stringify(list.slice(0, 200)));
      } catch {} // storage full or blocked: the app still opens, it just is not listed
    },
    // Opened an app: it moves to the top of "Your apps" (added if it came from someone's link), keeping its owner
    // key if this browser uploaded it. So the list is a history, most recent first.
    touch(id) {
      // A removed app stays removed when it is opened again (only Put back lists it again).
      const all = library.all();
      const entry = all.find((a) => a.id === id) || { id, ownerKey: null, addedAt: Date.now() };
      const list = [{ ...entry, openedAt: Date.now() }, ...all.filter((a) => a.id !== id)];
      try {
        localStorage.setItem(LIB_KEY, JSON.stringify(list.slice(0, 200)));
      } catch {}
    },
    remove(id, { forever = false } = {}) {
      if (forever) library.dismiss(id);
      try {
        localStorage.setItem(LIB_KEY, JSON.stringify(library.all().filter((a) => a.id !== id)));
      } catch {}
    },
    ownerKey(id) {
      const entry = library.all().find((a) => a.id === id);
      return entry ? entry.ownerKey : null;
    },
  };

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'style') Object.assign(node.style, v);
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined) node.append(c.nodeType ? c : document.createTextNode(c));
    return node;
  }

  // Renders an Android launcher icon. Adaptive icons are 108dp layers of which the middle 72dp show.
  function icon(app, size = 48) {
    const box = el('span', { class: 'icon', style: { '--s': `${size}px` } });
    box.style.setProperty('--s', `${size}px`);
    const ic = app && app.icon;
    if (ic && ic.kind === 'image') {
      box.append(el('img', { class: 'icon-img', src: ic.url, alt: '', draggable: 'false' }));
    } else if (ic && ic.kind === 'adaptive') {
      const bgi = ic.bg || {};
      const fgi = ic.fg || {};
      const bg = el('span', { class: 'icon-bg' });
      // A quote or backslash in the address must not break out of the CSS url("...").
      if (bgi.url) bg.style.backgroundImage = `url("${String(bgi.url).replace(/["\\\n\r]/g, encodeURIComponent)}")`;
      else bg.style.background = bgi.color || '';
      const inset = Math.max(0, Math.min(0.4, fgi.inset || 0));
      const fg = el('img', { class: 'icon-fg', src: fgi.url, alt: '', draggable: 'false' });
      Object.assign(fg.style, {
        width: `${150 * (1 - 2 * inset)}%`,
        height: `${150 * (1 - 2 * inset)}%`,
        left: `${-25 + 150 * inset}%`,
        top: `${-25 + 150 * inset}%`,
      });
      box.append(bg, fg);
    } else {
      const name = ((app && app.name) || '').trim() || '?';
      let hash = 0;
      for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
      const hues = [18, 32, 145, 200, 225, 262, 330];
      // [...name][0] keeps an emoji or other two-part character whole (name[0] would cut it in half).
      box.append(el('span', { class: 'icon-letter', style: { background: `hsl(${hues[Math.abs(hash) % hues.length]} 45% 38%)` } }, [...name][0].toUpperCase()));
    }
    return box;
  }

  function bytes(n) {
    if (!n && n !== 0) return '';
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
  }

  function ago(t) {
    if (!t) return ''; // no date known: show nothing rather than "NaN days ago"
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    const d = Math.floor(s / 86400);
    return d === 1 ? 'yesterday' : `${d} days ago`;
  }

  let toastTimer;
  let toastSeq = 0; // counts toasts shown; a delayed hide only counts for the toast that asked for it
  // A short message at the bottom. `action` ({ label, run }) adds a button to it, e.g. Undo.
  // Messages in the style of Sonner (shadcn/ui's toast): a bold first sentence, any rest softer below; an icon only
  // for success, warnings and errors (worked out from the words, or given as opts.type). Hovering pauses it and shows
  // its close button; swiping it to the right dismisses it.
  const TOAST_ICONS = {
    success: '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm3.86-9.81a.75.75 0 0 0-1.22-.88l-3.24 4.5-1.6-1.6a.75.75 0 1 0-1.06 1.06l2.22 2.22a.75.75 0 0 0 1.14-.09l3.76-5.21Z" clip-rule="evenodd"/></svg>',
    warning: '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M8.49 2.86c.66-1.15 2.36-1.15 3.02 0l6.28 10.88c.67 1.15-.17 2.6-1.51 2.6H3.72c-1.34 0-2.18-1.45-1.51-2.6L8.49 2.86ZM10 6a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0v-3.5A.75.75 0 0 1 10 6Zm0 8a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z" clip-rule="evenodd"/></svg>',
    error: '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-8-5a.75.75 0 0 1 .75.75v4.5a.75.75 0 0 1-1.5 0v-4.5A.75.75 0 0 1 10 5Zm0 10a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z" clip-rule="evenodd"/></svg>',
  };
  const toastType = (text) =>
    /could not|couldn.t|failed|not found|no longer|refused|did not|didn.t|invalid|too large|is not an|not an android/i.test(text) ? 'error'
      : /^wait|can.t|cannot|keeps the screen|one minute left|one at a time|still loading/i.test(text) ? 'warning'
        : /^(copied|saved|added|deleted|exported|link copied|done)|is back|was deleted|copied from|new phones now open|^updated/i.test(text) ? 'success'
          : '';
  function toast(text, ms = 2600, action = null, opts = {}) {
    let t = document.getElementById('toast');
    if (!t) t = el('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite' });
    // In full screen only the full-screen element is drawn: show the message inside it.
    const host = document.fullscreenElement || document.body;
    if (t.parentElement !== host) host.append(t);
    text = String(text ?? '');
    // A toast replacing another one must start clean: no leftover half-finished swipe from the old one.
    t.classList.remove('swiping');
    t.style.transform = '';
    t.style.opacity = '';
    t.onpointermove = t.onpointerup = t.onpointercancel = null;
    const mine = ++toastSeq;
    const hide = () => {
      // Late hides (the swipe's 200 ms wait, a hover timer) from an older toast must not hide the newer one.
      if (mine !== toastSeq) return;
      clearTimeout(toastTimer);
      t.classList.remove('show', 'swiping');
      t.style.transform = '';
      t.style.opacity = '';
    };
    const type = opts.type || toastType(text);
    t.dataset.type = type;
    // First sentence bold, the rest softer underneath.
    const cut = text.search(/[.!?]\s+\S/);
    const title = cut > 0 ? text.slice(0, cut + 1) : text;
    const desc = cut > 0 ? text.slice(cut + 1).trim() : '';
    const icon = type ? el('span', { class: 'toast-icon' }) : null;
    if (icon) icon.innerHTML = TOAST_ICONS[type];
    const close = el('button', { class: 'toast-close', type: 'button', 'aria-label': 'Close', title: 'Close', onclick: hide });
    close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    t.replaceChildren(
      ...(icon ? [icon] : []),
      el('span', { class: 'toast-text' }, el('span', { class: 'toast-title' }, title), desc ? el('span', { class: 'toast-desc' }, desc) : null),
      ...(action ? [el('button', { class: 'toast-action', type: 'button', onclick: () => (hide(), action.run()) }, action.label)] : []),
      close,
    );
    // Hovering keeps it on screen, so a longer message can be read to the end.
    let left = ms;
    let since = Date.now();
    const pause = () => {
      clearTimeout(toastTimer);
      left -= Date.now() - since;
    };
    const resume = () => {
      since = Date.now();
      clearTimeout(toastTimer);
      toastTimer = setTimeout(hide, Math.max(1000, left));
    };
    t.onmouseenter = pause;
    t.onmouseleave = resume;
    // Swipe to the right to dismiss.
    t.onpointerdown = (e) => {
      if (e.target.closest('button') || e.button > 0) return; // buttons, and right/middle clicks, do not start a swipe
      const x0 = e.clientX;
      let dx = 0;
      t.setPointerCapture(e.pointerId);
      t.classList.add('swiping');
      t.onpointermove = (m) => {
        dx = Math.max(0, m.clientX - x0);
        t.style.transform = `translateX(${dx}px)`;
        t.style.opacity = String(Math.max(0.2, 1 - dx / 220));
      };
      t.onpointerup = t.onpointercancel = () => {
        t.onpointermove = t.onpointerup = t.onpointercancel = null;
        t.classList.remove('swiping');
        if (dx > 70) {
          t.style.transform = 'translateX(120%)';
          t.style.opacity = '0';
          setTimeout(hide, 200);
        } else {
          t.style.transform = '';
          t.style.opacity = '';
        }
      };
    };
    // On the phone page it sits centred just above the phone, between the header and the phone, where the eye
    // already is. Other pages, small screens and full screen keep it in the top-right corner.
    const phoneEl = document.getElementById('phone');
    const anchored = phoneEl && host === document.body && !document.body.classList.contains('compact') && phoneEl.offsetWidth > 0;
    t.classList.toggle('anchored', !!anchored);
    t.style.left = t.style.top = '';
    if (anchored) {
      const p = phoneEl.getBoundingClientRect();
      const bar = document.querySelector('header.bar');
      const barBottom = bar ? bar.getBoundingClientRect().bottom : 0;
      const w = t.offsetWidth;
      const h = t.offsetHeight;
      const x = Math.min(innerWidth - w - 12, Math.max(12, p.left + p.width / 2 - w / 2));
      t.style.left = `${Math.round(x)}px`;
      t.style.top = `${Math.round(Math.max(barBottom + 6, p.top - h - 12))}px`;
    }
    t.classList.remove('show');
    void t.offsetWidth; // a message replacing another springs in again
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hide, ms);
  }

  async function api(path, opts = {}) {
    for (let i = 0; ; i++) {
      const res = await fetch(path, opts);
      const body = await res.json().catch(() => ({}));
      // The server was just (re)started and is still taking back its phones: wait a moment and ask again.
      if (res.status === 503 && body.starting && i < 90) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      if (!res.ok) throw Object.assign(new Error(body.error || `Request failed (${res.status})`), { status: res.status });
      return body;
    }
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = el('textarea', { style: { position: 'fixed', opacity: '0' } });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    }
  }

  // ---------- "Your apps": this browser's apps, most recently opened first ----------
  // Shown on the home page and below the phone on the phone page. On localhost, any uploaded apps already on this
  // PC are also included even on a fresh browser opening. Retries brief connection blips during startup/restarts.
  // The list it returns also carries `removed`: apps taken off it with Remove, kept so they can be put back.
  async function loadLibrary() {
    const saved = library.all();
    const removedIds = [...library.dismissed()];
    const ids = [...new Set([...saved.map((a) => a.id), ...removedIds])].slice(0, 200).map(encodeURIComponent).join(',');
    const delays = [250, 500, 800, 1200, 1500];
    let body = null;
    for (let i = 0; ; i++) {
      try {
        body = await api(`/api/apps?local=1${ids ? `&ids=${ids}` : ''}`);
        break;
      } catch (err) {
        if (err && err.status) return [];
        if (i >= delays.length) return [];
        await new Promise((r) => setTimeout(r, delays[i]));
      }
    }
    const apps = body.apps || [];
    const found = new Set(apps.map((a) => a.id));
    for (const s of saved) if (!found.has(s.id)) library.remove(s.id);
    // A removed app that no longer exists anywhere (deleted for good) leaves the Removed list too.
    for (const id of removedIds) if (!found.has(id)) library.forget(id);
    let hidden = library.dismissed();
    if (body.local) {
      // Once: apps removed in this browser before the server remembered Remove are passed on to it.
      let synced = false;
      try {
        synced = Boolean(localStorage.getItem(SYNCED_KEY));
      } catch {
        synced = true; // storage blocked: cannot remember it either, so do not push every time
      }
      if (!synced) {
        for (const a of apps) {
          if (hidden.has(a.id) && !a.removedAt) {
            syncRemoved(a.id, true);
            a.removedAt = Date.now();
          }
        }
        try {
          localStorage.setItem(SYNCED_KEY, '1');
        } catch {}
      }
      // From then on this PC's server decides: removed in any browser or window here = removed in this one, and
      // put back anywhere = back here too.
      hidden = new Set(apps.filter((a) => a.removedAt).map((a) => a.id));
      try {
        localStorage.setItem(DISMISSED_KEY, JSON.stringify([...hidden]));
      } catch {}
    }
    const visible = apps.filter((a) => !hidden.has(a.id));
    const order = new Map(saved.map((s, i) => [s.id, i]));
    visible.sort((a, b) => {
      const ia = order.has(a.id) ? order.get(a.id) : 1e9;
      const ib = order.has(b.id) ? order.get(b.id) : 1e9;
      return ia - ib;
    });
    // Most recently removed first.
    const localOrder = [...library.dismissed()];
    const when = (a) => a.removedAt || 0;
    visible.removed = apps
      .filter((a) => hidden.has(a.id))
      .sort((a, b) => when(b) - when(a) || localOrder.indexOf(b.id) - localOrder.indexOf(a.id));
    return visible;
  }

  // One row per app: Open, Copy link and Remove. `current` marks the app on this page's phone.
  // Remove never loses an app: it moves to "Removed apps" under the list (with Undo right away), from where it can
  // be put back. Only there, and only for apps uploaded in this browser, can it be deleted for good.
  function renderLibrary(apps, list, section, { current } = {}) {
    const removed = apps.removed || [];
    // What is on screen right now. Buttons and the Undo message can outlive the render that made them, so they must
    // work from this, not from the lists they were created with (otherwise Undo could bring back an old picture of
    // the list and make an app that was put back in between vanish, or reappear under Removed apps).
    list._libState = { apps, removed };
    const again = (nextApps, nextRemoved) => renderLibrary(Object.assign(nextApps, { removed: nextRemoved }), list, section, { current });
    const putBack = (app) => {
      library.undismiss(app.id);
      const now = list._libState || { apps, removed };
      // back in its old place (the list keeps its order; removed apps only hide)
      const order = library.all().map((a) => a.id);
      const pos = (a) => (order.includes(a.id) ? order.indexOf(a.id) : 1e9);
      again([...now.apps.filter((a) => a.id !== app.id), app].sort((a, b) => pos(a) - pos(b)), now.removed.filter((a) => a.id !== app.id));
    };
    list.replaceChildren(
      ...apps.map((app) => {
        const href = `/app/${encodeURIComponent(app.id)}`;
        const here = app.id === current;
        // Facts in their own columns (hidden on narrow screens), not one long joined string.
        const facts = [app.versionName && `Version ${app.versionName}`, bytes(app.size), ago(app.createdAt)].filter(Boolean);
        const drop = () => {
          library.dismiss(app.id); // hidden only: its entry (and the key that can delete it) stays in this browser
          const now = list._libState || { apps, removed };
          again(now.apps.filter((a) => a.id !== app.id), [app, ...now.removed.filter((a) => a.id !== app.id)]);
          toast(`Removed ${app.name}. It is kept under Removed apps.`, 6000, { label: 'Undo', run: () => putBack(app) });
        };
        return el(
          'li',
          { class: `app-row${here ? ' is-here' : ''}`, 'data-app': app.id },
          el('a', { class: 'app-main', href }, icon(app, 44), el('span', { class: 'app-text' }, el('strong', {}, app.name), el('span', {}, app.package || ''))),
          el('span', { class: 'app-facts' }, ...facts.map((f) => el('span', {}, f))),
          el(
            'div',
            { class: 'app-actions' },
            el('button', {
              class: 'btn btn-ghost',
              type: 'button',
              onclick: async () => toast((await copy(location.origin + href)) ? 'Link copied. Anyone who opens it gets their own phone.' : 'Could not copy the link'),
            }, 'Copy link'),
            el('button', { class: 'btn btn-quiet', type: 'button', title: 'Move it to Removed apps (you can put it back)', onclick: drop }, 'Remove'),
            here ? el('span', { class: 'app-here' }, 'On this phone') : el('a', { class: 'btn btn-ghost', href }, 'Open'),
          ),
        );
      }),
    );
    renderRemoved(section, removed, putBack, (app) => {
      const now = list._libState || { apps, removed };
      again(now.apps.slice(), now.removed.filter((a) => a.id !== app.id));
    });
    section.hidden = !apps.length && !removed.length;
  }

  // "Removed apps": a fold-out under the list. Put back for every app; Delete forever only for apps uploaded in this
  // browser (the server only lets the uploader delete), after a confirmation.
  function renderRemoved(section, removed, putBack, gone) {
    let box = section.querySelector('.removed-apps');
    if (!removed.length) return box && box.remove();
    if (!box) {
      box = el('details', { class: 'removed-apps' }, el('summary', {}), el('ul', { class: 'apps removed-list' }));
      section.append(box);
    }
    box.querySelector('summary').textContent = `Removed apps (${removed.length})`;
    box.querySelector('ul').replaceChildren(
      ...removed.map((app) => {
        const owned = Boolean(library.ownerKey(app.id));
        return el(
          'li',
          { class: 'app-row is-removed', 'data-app': app.id },
          el('span', { class: 'app-main' }, icon(app, 40), el('span', { class: 'app-text' }, el('strong', {}, app.name), el('span', {}, app.package || ''))),
          el(
            'div',
            { class: 'app-actions always' },
            owned
              ? el('button', {
                class: 'btn btn-quiet btn-danger',
                type: 'button',
                onclick: async () => {
                  if (!confirm(`Delete ${app.name} for good? It is removed from this computer and links to it stop working. This cannot be undone.`)) return;
                  try {
                    await api(`/api/apps/${encodeURIComponent(app.id)}`, { method: 'DELETE', headers: { 'X-Owner-Key': library.ownerKey(app.id) || '' } });
                  } catch (err) {
                    if (err.status !== 404) return toast(err.message);
                  }
                  library.remove(app.id);
                  library.forget(app.id);
                  gone(app);
                  toast(`${app.name} was deleted.`);
                },
              }, 'Delete forever')
              : null,
            el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => (putBack(app), toast(`${app.name} is back in your apps.`)) }, 'Put back'),
          ),
        );
      }),
    );
  }

  // ---------- the app's main colour: the background takes it on ----------
  // Read once from the app's icon (the most vivid hue, by weight of colourful pixels) and remembered per app, so
  // later visits start in the right colours. Grey or black-and-white icons give null: the palette's own colours stay.
  const COLOUR_KEY = 'handset.colours';
  const TINT_KEY = 'handset.tint'; // page path -> ready-made background colours, applied by each page's <head>
  const readJson = (k) => {
    try {
      return JSON.parse(localStorage.getItem(k)) || {};
    } catch {
      return {};
    }
  };
  const writeJson = (k, v) => {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  };
  const loadImage = (url) =>
    new Promise((res) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => res(null);
      im.src = url;
    });

  async function appColour(app) {
    const ic = app && app.icon;
    if (!ic || (ic.kind !== 'image' && ic.kind !== 'adaptive')) return null;
    const sig = JSON.stringify(ic);
    const cache = readJson(COLOUR_KEY);
    if (cache[app.id] && cache[app.id].sig === sig) return cache[app.id].rgb;
    const N = 40;
    const cv = document.createElement('canvas');
    cv.width = cv.height = N;
    const g = cv.getContext('2d', { willReadFrequently: true });
    if (ic.kind === 'image') {
      const im = await loadImage(ic.url);
      if (!im) return null;
      g.drawImage(im, 0, 0, N, N);
    } else {
      const bgi = ic.bg || {};
      if (bgi.url) {
        const im = await loadImage(bgi.url);
        if (im) g.drawImage(im, -N * 0.25, -N * 0.25, N * 1.5, N * 1.5);
      } else if (bgi.color) {
        g.fillStyle = bgi.color;
        g.fillRect(0, 0, N, N);
      }
      const fg = ic.fg && ic.fg.url ? await loadImage(ic.fg.url) : null;
      if (fg) {
        const inset = Math.max(0, Math.min(0.4, ic.fg.inset || 0));
        const size = N * 1.5 * (1 - 2 * inset);
        const at = N * (-0.25 + 1.5 * inset);
        g.drawImage(fg, at, at, size, size);
      }
    }
    let px;
    try {
      px = g.getImageData(0, 0, N, N).data;
    } catch {
      return null;
    }
    // Hue histogram (10-degree bins) weighted by how vivid each pixel is; greys, white and black do not count.
    const bins = Array.from({ length: 36 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
    let total = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i + 3] < 200) continue;
      const r = px[i] / 255;
      const gr = px[i + 1] / 255;
      const b = px[i + 2] / 255;
      const max = Math.max(r, gr, b);
      const min = Math.min(r, gr, b);
      const d = max - min;
      if (d < 0.12) continue;
      const l = (max + min) / 2;
      const s = d / (1 - Math.abs(2 * l - 1));
      let h = max === r ? ((gr - b) / d) % 6 : max === gr ? (b - r) / d + 2 : (r - gr) / d + 4;
      h = (h * 60 + 360) % 360;
      const w = s * (1 - Math.abs(2 * l - 1));
      const bin = bins[Math.floor(h / 10) % 36];
      bin.w += w;
      bin.r += px[i] * w;
      bin.g += px[i + 1] * w;
      bin.b += px[i + 2] * w;
      total += w;
    }
    let best = -1;
    let bestW = 0;
    for (let k = 0; k < 36; k++) {
      const w = bins[k].w + 0.5 * (bins[(k + 35) % 36].w + bins[(k + 1) % 36].w);
      if (w > bestW) {
        bestW = w;
        best = k;
      }
    }
    let rgb = null;
    if (best >= 0 && total > N * N * 0.02) {
      const pickBin = [best, (best + 35) % 36, (best + 1) % 36].map((k) => bins[k]).sort((x, y) => y.w - x.w)[0];
      if (pickBin.w > 0) rgb = [pickBin.r, pickBin.g, pickBin.b].map((v) => Math.round(v / pickBin.w));
    }
    cache[app.id] = { sig, rgb };
    writeJson(COLOUR_KEY, cache);
    return rgb;
  }

  function toHsl([r, g, b]) {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    const l = (max + min) / 2;
    if (!d) return [0, 0, l];
    const s = d / (1 - Math.abs(2 * l - 1));
    let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(h * 60 + 360) % 360, s, l];
  }
  const hsl = (h, s, l, a = 1) => `hsl(${Math.round(((h % 360) + 360) % 360)} ${Math.round(Math.min(1, s) * 100)}% ${Math.round(l * 100)}% / ${a})`;

  // Background colours from one app (or two, on the two-phone page: left glow from the first, right from the
  // second). Dark and light versions are both set, so switching the theme needs nothing more.
  function tint(main, second) {
    const root = document.documentElement;
    const store = readJson(TINT_KEY);
    if (!main) {
      delete root.dataset.appTint;
      delete store[location.pathname];
      writeJson(TINT_KEY, store);
      return;
    }
    const [h, s0] = toHsl(main);
    const s = Math.min(0.85, Math.max(0.42, s0));
    const two = second ? toHsl(second) : null;
    const h2 = two ? two[0] : h + 42;
    const s2 = two ? Math.min(0.85, Math.max(0.42, two[1])) : s;
    const vars = {
      '--tint-a-dark': hsl(h, s, 0.36, 0.62),
      '--tint-b-dark': hsl(h2, s2, 0.5, 0.3),
      '--tint-c-dark': hsl(h - 38, s, 0.5, 0.22),
      '--tint-a-light': hsl(h, s * 0.9, 0.8, 0.8),
      '--tint-b-light': hsl(h2, s2 * 0.9, 0.82, 0.65),
      '--tint-c-light': hsl(h - 38, s * 0.8, 0.84, 0.55),
    };
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
    root.dataset.appTint = '';
    // Remembered for this page, so the next visit paints these colours straight away. Kept small.
    delete store[location.pathname];
    store[location.pathname] = vars;
    const keys = Object.keys(store);
    for (const k of keys.slice(0, Math.max(0, keys.length - 60))) delete store[k];
    writeJson(TINT_KEY, store);
  }

  // ---------- phones in use (this PC only) ----------
  // A header button "N phones in use" (home page and phone page) that opens every session running on this PC, the
  // one this page shows marked Current and listed first. × ends that session and shuts its phone down; a phone left
  // busy with no session is listed too. A visitor on a shared link gets 403 from /api/phones: nothing is shown.
  // opts.current(): this page's session id, if any. opts.onChange(n): the number listed changed. opts.onCurrentEnded():
  // the Current session was ended from this list (the server also tells every tab showing it to close, ?close=1).
  function phonesInUse(opts = {}) {
    const KIND = { standard: 'Standard', light: 'Light' };
    const STATE = { waiting: 'waiting for memory', starting: 'starting', booting: 'starting', installing: 'installing the app', launching: 'opening the app', reconnecting: 'reconnecting' };
    const label = el('span', {});
    const btn = el('button', { class: 'btn btn-quiet in-use-btn', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, label);
    btn.insertAdjacentHTML('beforeend', '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>');
    const menu = el('div', { class: 'menu in-use-menu', role: 'menu', 'aria-label': 'Phones in use', hidden: true });
    const box = el('div', { class: 'kind in-use', hidden: true }, btn, menu);
    const bar = document.querySelector('.bar-actions');
    if (bar) bar.insertBefore(box, document.getElementById('themeBtn') || bar.firstChild);
    const ending = new Set(); // ids being ended: kept off the list even if a refresh still has them
    let shown = -1;
    let denied = false;
    let seq = 0;

    const close = () => {
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    };
    function phoneIcon() {
      const ic = el('span', { class: 'icon in-use-phone' });
      ic.style.setProperty('--s', '36px');
      ic.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 18h2"/></svg>';
      return ic;
    }
    function row(ic, name, tag, meta, endLabel, run) {
      const x = el('button', { class: 'in-use-end', type: 'button', title: endLabel, 'aria-label': endLabel });
      x.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
      x.addEventListener('click', (e) => {
        e.stopPropagation();
        x.disabled = true;
        run();
      });
      const title = el('span', { class: 'in-use-name' }, el('strong', {}, name), tag ? el('span', { class: 'in-use-tag' }, tag) : null);
      return el('div', { class: `in-use-row${tag ? ' is-current' : ''}`, role: 'menuitem' },
        el('span', { class: 'in-use-main' }, ic, el('span', { class: 'in-use-text' }, title, el('span', {}, meta))), x);
    }
    function render(phones) {
      const current = opts.current ? opts.current() : null;
      const sessions = (phones ? phones.sessions : []).filter((s) => !ending.has(s.id));
      sessions.sort((a, b) => (b.id === current) - (a.id === current) || b.createdAt - a.createdAt);
      const orphans = (phones ? phones.orphans : []).filter((o) => !ending.has(o.serial));
      const n = sessions.length + orphans.length;
      box.hidden = !n;
      if (n !== shown) {
        shown = n;
        if (opts.onChange) opts.onChange(n);
      }
      if (!n) return close();
      label.textContent = `${n} phone${n === 1 ? '' : 's'} in use`;
      const rows = sessions.map((s) => {
        const kind = KIND[s.phone] || (s.phone ? s.phone[0].toUpperCase() + s.phone.slice(1) : '');
        const shape = s.display && s.display.size === 'tablet' ? 'tablet' : 'phone';
        const mine = s.id === current;
        const where = STATE[s.state] || (mine ? 'this tab' : s.open ? 'open in another tab' : 'no tab open');
        const meta = [`${kind} ${shape}`.trim(), where, s.createdAt && `started ${ago(s.createdAt)}`].filter(Boolean).join(', ');
        const what = mine ? 'End this session and shut its phone down' : `End ${s.app.name} and shut its phone down`;
        return row(icon(s.app, 36), s.app.name, mine ? 'Current' : '', meta, what, () => end(s.id, `/api/sessions/${encodeURIComponent(s.id)}?close=1`, mine ? 'this session' : s.app.name));
      });
      for (const o of orphans) rows.push(row(phoneIcon(), 'Phone with no session', '', o.serial, 'Shut this phone down', () => end(o.serial, `/api/phones/${o.serial}`, 'the phone')));
      menu.replaceChildren(...rows);
    }
    async function refresh() {
      if (denied) return render(null);
      const my = ++seq;
      let phones = null;
      try {
        phones = await api('/api/phones');
      } catch (e) {
        if (e.status === 403 || e.status === 404) denied = true; // a shared link, or an older server without the list
      }
      if (my === seq) render(phones);
    }
    async function end(key, url, name) {
      ending.add(key);
      try {
        await api(url, { method: 'DELETE' });
        toast(`Ended ${name}. Its phone is shut down.`);
        if (opts.current && key === opts.current() && opts.onCurrentEnded) opts.onCurrentEnded(); // ended here: this tab goes too
      } catch (e) {
        toast(e.message || `Could not end ${name}`);
      } finally {
        await refresh();
        ending.delete(key);
      }
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.hidden = !menu.hidden;
      btn.setAttribute('aria-expanded', String(!menu.hidden));
      if (!menu.hidden) refresh();
    });
    document.addEventListener('click', (e) => {
      if (!e.composedPath().includes(box)) close();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || menu.hidden) return;
      e.stopPropagation(); // on the phone page Esc must not also press Back on the phone
      close();
    }, true);
    refresh();
    setInterval(() => !document.hidden && refresh(), 10000);
    return { refresh };
  }

  return { library, el, icon, bytes, ago, toast, api, copy, loadLibrary, renderLibrary, appColour, tint, phonesInUse };
})();
