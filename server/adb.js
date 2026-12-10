const { ADB } = require('./config');
const { run } = require('./util');

// One install at a time per phone. Two side by side on one phone (an app installed in advance and the sign-in
// helper) hung for minutes or failed with no reason given (seen 2026-12-10, 80 MB app on a busy PC).
const installQueue = new Map(); // serial -> promise of the install running last

function adb(serial, args, opts) {
  const call = () => run(ADB, serial ? ['-s', serial, ...args] : args, opts);
  if (!serial || !/^install(-multiple)?$/.test(args[0])) return call();
  const before = installQueue.get(serial) || Promise.resolve();
  const mine = before.catch(() => {}).then(call);
  const tail = mine.catch(() => {});
  installQueue.set(serial, tail);
  tail.then(() => installQueue.get(serial) === tail && installQueue.delete(serial));
  return mine;
}

const shell = async (serial, cmd, opts) => (await adb(serial, ['shell', cmd], opts)).stdout;

async function screencap(serial) {
  const { stdout } = await adb(serial, ['exec-out', 'screencap', '-p'], { encoding: 'buffer', timeout: 15000 });
  return stdout;
}

module.exports = { adb, shell, screencap };
