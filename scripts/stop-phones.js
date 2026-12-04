// Stops every Android Emulator Online phone. Phones keep running when the server stops (so restarts don't end sessions);
// run this when you want them gone:  npm run stop-phones
//
// Frozen phones (the spare, or a phone whose tab was closed) ignore a polite "quit", so each phone is woken first
// and force-closed if it does not close. Only this project's emulators are touched, never your own.
const fs = require('fs');
const path = require('path');
const cfg = require('../server/config');
const { DevicePool, Device } = require('../server/pool');
const { readJson } = require('../server/util');

(async () => {
  const pool = new DevicePool();
  const saved = [].concat(readJson(path.join(cfg.DATA, 'devices.json'), []));
  const running = await pool.ourEmulators(); // frozen ones included, which adb may not list
  const online = await pool.onlineSerials();
  const slots = new Set();
  const slotOf = (port) => (port - cfg.BASE_PORT) / 2;
  for (const port of running.keys()) slots.add(slotOf(port));
  for (const serial of online) slots.add(slotOf(Number(serial.split('-')[1])));
  const ours = [...slots].filter((s) => Number.isInteger(s) && s >= 0 && s < cfg.MAX_SLOTS);
  await Promise.all(
    ours.map(async (slot) => {
      const prev = saved.find((s) => s.slot === slot);
      const d = new Device(slot, prev && prev.avd);
      if (prev) Object.assign(d, { pid: prev.pid || null, qemuPid: prev.qemuPid || null, paused: Boolean(prev.paused) });
      await pool.kill(d);
      console.log(`stopped ${d.serial}`);
    }),
  );
  // The lists of phones and sessions go too, with their backup copies, so the next start begins clean.
  for (const name of ['devices.json', 'sessions.json']) {
    for (const suffix of ['', '.bak', '.tmp']) fs.rmSync(path.join(cfg.DATA, name + suffix), { force: true });
  }
  console.log(ours.length ? `Stopped ${ours.length} phone(s).` : 'No Android Emulator Online phones were running.');
})();
