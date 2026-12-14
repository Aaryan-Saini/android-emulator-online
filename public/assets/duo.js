// The two-phone page (/duo/<app>): two independent phones side by side. Each is the normal phone page in a frame
// (?embed=1&slot=N), with its own session, account and keyboard focus. Phone 1 carries on with the phone the
// visitor came from; phone 2 gets a phone of its own. Clicking a phone's app name shows another app on it; the
// frame tells this page, so a reload shows the same apps.
(() => {
  const $ = (id) => document.getElementById(id);
  const startId = location.pathname.split('/')[2];
  const PANES = [1, 2];
  const PICK_KEY = 'handset.duo'; // which app each phone shows, kept for this tab (survives a reload)

  let picks = {};
  try {
    picks = JSON.parse(sessionStorage.getItem(PICK_KEY) || '{}') || {};
  } catch {}
  if (picks.start !== startId) picks = { start: startId }; // opened from another app: start over
  for (const n of PANES) if (!picks[n]) picks[n] = startId;
  const remember = () => {
    try {
      sessionStorage.setItem(PICK_KEY, JSON.stringify(picks));
    } catch {} // storage blocked or full: the page still works, a reload just starts over
  };
  remember();

  function src(n) {
    const id = picks[n];
    const q = new URLSearchParams({ embed: '1', slot: String(n) });
    // Phone 2 starts on a phone of its own, never the one phone 1 carries on with. After that, a reload of this
    // page finds its phone again (its session is saved per frame).
    if (n === 2 && !sessionStorage.getItem(`handset.session.${id}.2`)) q.set('new', '1');
    return `/app/${encodeURIComponent(id)}?${q}`;
  }
  const updateBack = () => ($('oneBtn').href = `/app/${encodeURIComponent(picks[1])}`);

  // A phone switched to another app (it navigates itself; just remember it).
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || !e.data || e.data.type !== 'duo-app') return;
    const n = Number(e.data.slot);
    if (!PANES.includes(n) || typeof e.data.app !== 'string') return;
    picks[n] = e.data.app;
    remember();
    updateBack();
    tintFromApps();
  });

  // A phone's session was ended from the "phones in use" list: that pane closes like its cross does. If the other one
  // ends too (both were ended together), nothing is left to show: go to the home page.
  const over = new Set();
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || !e.data || e.data.type !== 'duo-ended') return;
    const n = Number(e.data.slot);
    if (!PANES.includes(n) || over.has(n)) return;
    over.add(n);
    setTimeout(() => {
      if (over.size < PANES.length) return closePane(n);
      closing = true;
      for (const p of PANES) sessionStorage.removeItem(keyOf(p));
      sessionStorage.removeItem(PICK_KEY);
      window.close();
      setTimeout(() => location.replace('/'), 150);
    }, 400);
  });

  // The background: left glow from phone 1's app, right glow from phone 2's.
  async function tintFromApps() {
    try {
      const ids = [...new Set([picks[1], picks[2]])];
      const { apps } = await Handset.api(`/api/apps?ids=${ids.map(encodeURIComponent).join(',')}`);
      const byId = new Map((apps || []).map((a) => [a.id, a]));
      const [c1, c2] = await Promise.all([1, 2].map((n) => (byId.get(picks[n]) ? Handset.appColour(byId.get(picks[n])) : null)));
      Handset.tint(c1 || c2, c1 && c2 ? c2 : null);
    } catch {}
  }
  tintFromApps();

  // The cross in a phone's corner: end that phone (frees its memory) and carry on with the other one as the normal
  // single-phone page, on the very same phone (its session is handed to that page, so nothing restarts).
  const keyOf = (n) => `handset.session.${picks[n]}.${n}`;
  let closing = false;
  async function closePane(n) {
    if (closing) return;
    closing = true;
    const keep = n === 1 ? 2 : 1;
    const gone = sessionStorage.getItem(keyOf(n));
    const kept = sessionStorage.getItem(keyOf(keep));
    $(`frame${n}`).src = 'about:blank'; // stop it first, so it cannot reconnect or ask for another phone
    document.querySelector(`[data-close="${n}"]`).closest('.pane').classList.add('is-closing');
    // A plain request that survives leaving the page. (Handset.api would wait up to 90 s while the server is starting
    // up, leaving this page stuck on a half-closed phone.)
    if (gone) fetch(`/api/sessions/${encodeURIComponent(gone)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
    for (const p of PANES) sessionStorage.removeItem(keyOf(p)); // a later two-phone page starts clean
    sessionStorage.removeItem(PICK_KEY);
    if (kept) sessionStorage.setItem(`handset.session.${picks[keep]}`, kept);
    location.href = `/app/${encodeURIComponent(picks[keep])}`;
  }
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => closePane(Number(b.dataset.close))));
  // "Back to one phone" is the same as closing phone 2 (it used to leave phone 2 running unseen).
  $('oneBtn').addEventListener('click', (e) => {
    if (e.button || e.ctrlKey || e.metaKey || e.shiftKey) return; // opening it in a new tab: leave both running
    e.preventDefault();
    closePane(2);
  });

  // Back here from the browser's back button after closing a phone: the page comes back with an empty frame, so
  // start it fresh.
  addEventListener('pageshow', (e) => {
    if (e.persisted && closing) location.reload();
  });

  for (const n of PANES) $(`frame${n}`).src = src(n);
  updateBack();
})();
