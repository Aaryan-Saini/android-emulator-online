// Freezing and waking phone processes on Windows, through one PowerShell that stays open.
// A fresh PowerShell per command spent 0.3 s starting and then compiled the C# below every time: 5-6 s per wake-up
// on a busy 6-core PC (measured 2026-12-10), which alone used up the whole "app open in under 5 s" budget. Here it
// is compiled once, and each command after that takes milliseconds.
const { spawn } = require('child_process');

const TYPES = `Add-Type -Name N -Namespace H -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(System.IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(System.IntPtr h); [DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(System.IntPtr h);'`;
const STEPS = {
  suspend: '[void][H.N]::NtSuspendProcess($h)',
  resume: '[void][H.N]::NtResumeProcess($h)',
  trim: '[void][H.N]::EmptyWorkingSet($h)',
};

let proc = null;
let seq = 0;
const pending = new Map(); // command number -> resolve

// Everything waiting on the helper fails at once (third argument true: no answer, as opposed to a "no" answer).
function failAll() {
  const all = [...pending.values()];
  pending.clear();
  for (const done of all) done(false, '', true);
}

function shell() {
  if (proc) return proc;
  const p = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', '-'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = /^done:(\d+):(\w+)(?::(.*))?/.exec(buf.slice(0, i).trim());
      buf = buf.slice(i + 1);
      if (m && pending.has(m[1])) {
        pending.get(m[1])(m[2] === 'ok', m[3] || '');
        pending.delete(m[1]);
      }
    }
  });
  const gone = () => {
    if (proc !== p) return;
    proc = null;
    failAll();
  };
  p.on('exit', gone);
  p.on('error', gone);
  p.stdin.on('error', gone);
  p.stdin.write(`${TYPES}\n`);
  proc = p;
  return p;
}

function execPs(buildCmd, timeout = 20000, { resetOnTimeout = true } = {}) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, value: '', noAnswer: false });
  return new Promise((resolve) => {
    const id = String(++seq);
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, value: '', noAnswer: true });
      // A PowerShell that does not answer in time is stuck (or was never able to start): every later command would
      // wait behind it and time out too. End it, so the next command starts a fresh one.
      if (resetOnTimeout && proc) {
        const p = proc;
        proc = null; // later commands start a fresh one instead of writing to the dying one
        failAll();
        p.kill();
      }
    }, timeout);
    pending.set(id, (ok, value, noAnswer) => {
      clearTimeout(timer);
      resolve({ ok, value: value || '', noAnswer: Boolean(noAnswer) });
    });
    // One line per command: PowerShell reading from stdin runs each complete line as it arrives.
    try {
      shell().stdin.write(buildCmd(id));
    } catch {
      pending.delete(id);
      clearTimeout(timer);
      resolve({ ok: false, value: '', noAnswer: true });
    }
  });
}

// Run actions (suspend, resume, trim) on a process. Resolves true when done, false if it failed or took too long.
function processActions(pid, actions, timeout = 20000) {
  const steps = actions.map((a) => STEPS[a]).filter(Boolean);
  if (!Number.isInteger(pid) || pid <= 0 || !steps.length) return Promise.resolve(false);
  return execPs(
    (id) => `try { $h = (Get-Process -Id ${pid} -ErrorAction Stop).Handle; ${steps.join('; ')}; 'done:${id}:ok' } catch { 'done:${id}:failed' }\n`,
    timeout,
  ).then((r) => r.ok);
}

// Set CPU processor affinity mask for a process via the warm helper, avoiding cold PowerShell startup lag.
function setAffinity(pid, mask, timeout = 10000) {
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(mask) || mask <= 0) return Promise.resolve(false);
  return execPs(
    (id) => `try { (Get-Process -Id ${pid} -ErrorAction Stop).ProcessorAffinity = [IntPtr]${mask}; 'done:${id}:ok' } catch { 'done:${id}:failed' }\n`,
    timeout,
  ).then((r) => r.ok);
}

// The program a process id belongs to, lower case and without ".exe": '' when there is no such process, null when
// that can't be told in time. Asked through the open PowerShell, because starting tasklist took 1-7 s on a busy PC.
function processName(pid, timeout = 3000) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  return execPs(
    (id) => `try { 'done:${id}:ok:' + (Get-Process -Id ${pid} -ErrorAction Stop).ProcessName } catch { 'done:${id}:failed' }\n`,
    timeout,
    { resetOnTimeout: false },
  ).then((r) => (r.noAnswer ? null : r.ok ? r.value.trim().toLowerCase() : ''));
}

// Compile the code ahead of the first wake-up, so that one is fast too.
function warm() {
  if (process.platform === 'win32') shell();
}

function stop() {
  if (proc) {
    try {
      proc.stdin.end();
    } catch {}
  }
}

module.exports = { processActions, setAffinity, processName, warm, stop };
