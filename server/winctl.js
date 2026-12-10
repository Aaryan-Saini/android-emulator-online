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

function shell() {
  if (proc) return proc;
  const p = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', '-'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = /^done:(\d+):(\w+)/.exec(buf.slice(0, i).trim());
      buf = buf.slice(i + 1);
      if (m && pending.has(m[1])) {
        pending.get(m[1])(m[2] === 'ok');
        pending.delete(m[1]);
      }
    }
  });
  const gone = () => {
    if (proc !== p) return;
    proc = null;
    for (const done of pending.values()) done(false);
    pending.clear();
  };
  p.on('exit', gone);
  p.on('error', gone);
  p.stdin.on('error', gone);
  p.stdin.write(`${TYPES}\n`);
  proc = p;
  return p;
}

// Run actions (suspend, resume, trim) on a process. Resolves true when done, false if it failed or took too long.
function processActions(pid, actions, timeout = 20000) {
  const steps = actions.map((a) => STEPS[a]).filter(Boolean);
  if (!Number.isInteger(pid) || pid <= 0 || !steps.length) return Promise.resolve(false);
  return new Promise((resolve) => {
    const id = String(++seq);
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve(false);
    }, timeout);
    pending.set(id, (ok) => {
      clearTimeout(timer);
      resolve(ok);
    });
    // One line per command: PowerShell reading from stdin runs each complete line as it arrives.
    const line = `try { $h = (Get-Process -Id ${pid} -ErrorAction Stop).Handle; ${steps.join('; ')}; 'done:${id}:ok' } catch { 'done:${id}:failed' }\n`;
    try {
      shell().stdin.write(line);
    } catch {
      pending.delete(id);
      clearTimeout(timer);
      resolve(false);
    }
  });
}

// Compile the code ahead of the first wake-up, so that one is fast too.
function warm() {
  if (process.platform === 'win32') shell();
}

function stop() {
  if (proc) proc.stdin.end();
}

module.exports = { processActions, warm, stop };
