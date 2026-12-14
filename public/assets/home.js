(() => {
  const { library, bytes, api } = Handset;
  const $ = (id) => document.getElementById(id);
  const drop = $('drop');
  const fileInput = $('file');
  let busy = false;

  // ---------- upload ----------
  function setDrop(title, sub, progress) {
    $('dropTitle').textContent = title;
    $('dropSub').innerHTML = sub;
    $('dropProgress').style.width = progress === undefined ? '0' : `${progress}%`;
    // The phone on the right fills up from the bottom as the upload runs.
    document.body.classList.toggle('uploading', progress !== undefined);
    document.body.style.setProperty('--upload', progress === undefined ? 0 : progress / 100);
  }
  const resetDrop = () => setDrop('Drop an APK here', 'or <u>choose a file</u>. .apk, .apks or .xapk, up to 1 GB.');

  function showError(msg) {
    $('uploadError').textContent = msg;
    $('uploadError').hidden = !msg;
  }

  function upload(file) {
    if (!file) return;
    if (busy) return Handset.toast('One upload at a time: wait for this one to finish.');
    showError('');
    const ext = (file.name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
    if (ext === '.aab') return showError('.aab bundles cannot be installed directly. Export an APK, or a universal .apks with bundletool, and upload that.');
    if (!['.apk', '.apks', '.xapk', '.apkm'].includes(ext)) return showError('That is not an Android app. Choose an .apk, .apks or .xapk file.');
    busy = true;
    drop.classList.add('busy');
    setDrop(`Uploading ${file.name}`, `0% of ${bytes(file.size)}`, 0);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/apps');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.round((e.loaded / e.total) * 100);
      setDrop(`Uploading ${file.name}`, `${pct}% of ${bytes(file.size)}`, pct);
      if (pct === 100) setDrop('Reading the app', 'Checking the package and pulling out its icon.', 100);
    };
    xhr.onload = () => {
      let body = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && body.app) {
        library.add(body.app.id, body.ownerKey);
        setDrop(`${body.app.name} is ready`, 'Opening a phone for you…', 100);
        location.href = `/app/${body.app.id}`;
        return;
      }
      fail(body.error || `Upload failed (${xhr.status})`);
    };
    xhr.onerror = () => fail('The upload was interrupted. Check your connection and try again.');
    // Cut off by the browser or the network without an error event: without these the box would stay stuck on "Uploading".
    xhr.onabort = xhr.ontimeout = xhr.onerror;
    xhr.send(file);
  }

  function fail(msg) {
    busy = false;
    drop.classList.remove('busy');
    resetDrop();
    showError(msg);
  }

  // Back from the phone page (even from bfcache): reset any locked upload state and refresh the recent apps list.
  addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    if (busy) {
      busy = false;
      drop.classList.remove('busy');
      resetDrop();
      showError('');
    }
    renderLibrary();
    renderPool();
    inUse.refresh();
  });
  addEventListener('storage', (e) => {
    if (e.key === 'handset.apps' || e.key === 'handset.dismissed' || e.key === null) renderLibrary();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    renderLibrary();
    renderPool();
  });

  fileInput.addEventListener('change', () => {
    upload(fileInput.files[0]);
    fileInput.value = '';
  });
  for (const way of [drop, document.querySelector('.hero-device')]) {
    way.addEventListener('click', (e) => {
      if (busy) e.preventDefault();
    });
  }

  // Drop a file anywhere on the page.
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    document.body.classList.add('dragging');
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) document.body.classList.remove('dragging');
  });
  window.addEventListener('dragover', (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    document.body.classList.remove('dragging');
    const files = e.dataTransfer.files;
    // Only one app is uploaded at a time: say so instead of silently ignoring the others.
    if (files.length > 1 && !busy) Handset.toast('Only the first file was uploaded. Drop the others one at a time.');
    upload(files[0]);
  });

  // ---------- library ----------
  let libSeq = 0;
  async function renderLibrary() {
    const seq = ++libSeq;
    const apps = await Handset.loadLibrary(); // most recently opened first
    if (seq !== libSeq) return;
    if (!apps.length) {
      Handset.renderLibrary(apps, $('apps'), $('library')); // only "Removed apps" (if any) stays to put them back
      return Handset.tint(null); // no apps on the list: the palette's own colours
    }
    Handset.renderLibrary(apps, $('apps'), $('library'));

    // The hero is always an upright phone: it shows the newest phone-shaped upright screenshot (tablet and landscape
    // ones are skipped), else the default picture.
    const shots = apps.filter((a) => a.screenshot).slice(0, 6);
    const load = (a) => new Promise((ok) => {
      const img = new Image();
      img.onload = () => ok({ a, img });
      img.onerror = () => ok(null);
      img.src = a.screenshot;
    });
    const loaded = (await Promise.all(shots.map(load))).filter(Boolean);
    if (seq !== libSeq) return;
    const phoneShaped = ({ img }) => img.naturalHeight > img.naturalWidth && img.naturalWidth / img.naturalHeight < 0.55;
    const pick = loaded.find(phoneShaped);
    // The background takes on the colour of the app shown on the phone (else the most recent one).
    Handset.appColour(pick ? pick.a : apps[0]).then((c) => Handset.tint(c)).catch(() => {});
    if (pick) {
      $('heroShot').src = pick.img.src;
      $('heroShot').alt = `${pick.a.name} running on Android Emulator Online`;
    }
  }

  // On this PC the phones in use are a list (Handset.phonesInUse); a visitor on a shared link only sees the count.
  let listed = 0;
  let poolStats = null;
  function renderNote() {
    const pool = poolStats;
    $('poolNote').textContent = !pool || listed ? '' : pool.queued ? `${pool.queued} waiting for a phone`
      : pool.max ? `${Math.max(0, pool.max - pool.busy)} of ${pool.max} phones free`
      : pool.busy ? `${pool.busy} phone${pool.busy === 1 ? '' : 's'} in use` : ''; // no fixed limit: as many as memory allows
  }
  const inUse = Handset.phonesInUse({ onChange: (n) => ((listed = n), renderNote()) });
  async function renderPool() {
    try {
      ({ pool: poolStats } = await api('/api/status'));
    } catch {
      poolStats = null;
    }
    renderNote();
  }

  renderLibrary();
  renderPool();
  setInterval(() => document.hidden || renderPool(), 10000);
})();
