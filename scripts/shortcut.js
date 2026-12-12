// Puts an "Android Emulator Online" shortcut on the desktop. Opening it starts the server (if it isn't already running)
// and opens it in the browser.   npm run shortcut
// Also runs automatically after `npm install` (and early in `npm run setup`, skip with --no-shortcut).
//   Windows: Desktop\Android Emulator Online.lnk
//   macOS:   ~/Desktop/Android Emulator Online.command (opens Terminal briefly)
//   Linux:   an app-menu entry, plus a launcher on the desktop when there is one
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const NAME = 'Android Emulator Online';
const LIVE = path.join(ROOT, 'scripts', 'live.js');

function windows() {
  const ps = `$desktop = [Environment]::GetFolderPath('Desktop')
if (-not $desktop) { $desktop = [Environment]::GetFolderPath('DesktopDirectory') }
if (-not $desktop -and $env:USERPROFILE) { $desktop = Join-Path $env:USERPROFILE 'Desktop' }
if (-not (Test-Path -LiteralPath $desktop)) { New-Item -ItemType Directory -Path $desktop -Force | Out-Null }
$file = Join-Path $desktop 'Android Emulator Online.lnk'
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($file)
$s.TargetPath = $env:AEO_NODE
$s.Arguments = '"' + $env:AEO_LIVE + '" --pause-on-error'
$s.WorkingDirectory = $env:AEO_ROOT
$s.IconLocation = $env:AEO_ICON + ',0'
$s.Description = 'Start Android Emulator Online and open it in the browser'
$s.WindowStyle = 1
$s.Save()
$file`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, AEO_NODE: process.execPath, AEO_LIVE: LIVE, AEO_ROOT: ROOT, AEO_ICON: path.join(ROOT, 'public', 'assets', 'icon.ico') },
  }).trim();
}

// A shell-safe single-quoted string.
const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function mac() {
  const file = path.join(os.homedir(), 'Desktop', `${NAME}.command`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n# Starts ${NAME} and opens it in the browser.\ncd ${sh(ROOT)} && exec ${sh(process.execPath)} ${sh(LIVE)} --pause-on-error\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function linux() {
  // .desktop Exec quoting: arguments in double quotes, with " ` $ \ escaped.
  // (a literal % must be doubled, or a folder name like "100%" is read as a field code)
  const q = (s) => `"${String(s).replace(/(["`$\\])/g, '\\$1').replace(/%/g, '%%')}"`;
  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${NAME}`,
    'Comment=Start Android Emulator Online and open it in the browser',
    `Exec=${q(process.execPath)} ${q(LIVE)} --pause-on-error`,
    `Path=${ROOT}`,
    `Icon=${path.join(ROOT, 'public', 'assets', 'favicon.svg')}`,
    'Terminal=true',
    'Categories=Development;',
    '',
  ].join('\n');
  const made = [];
  const apps = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'applications');
  fs.mkdirSync(apps, { recursive: true });
  const menuFile = path.join(apps, 'android-emulator-online.desktop');
  fs.writeFileSync(menuFile, entry);
  fs.chmodSync(menuFile, 0o755);
  made.push(menuFile);
  let desktop = '';
  try {
    desktop = execFileSync('xdg-user-dir', ['DESKTOP'], { encoding: 'utf8', timeout: 5000 }).trim();
  } catch {}
  if (!desktop) desktop = path.join(os.homedir(), 'Desktop');
  if (fs.existsSync(desktop) && desktop !== os.homedir()) {
    const file = path.join(desktop, 'android-emulator-online.desktop');
    fs.writeFileSync(file, entry);
    fs.chmodSync(file, 0o755);
    try {
      execFileSync('gio', ['set', file, 'metadata::trusted', 'true'], { timeout: 5000, stdio: 'ignore' }); // GNOME: "Allow Launching"
    } catch {}
    made.unshift(file);
  }
  return made.join(' and ');
}

// Makes (or refreshes) the shortcut and returns where it is. Throws if this system cannot have one.
function makeShortcut() {
  if (process.platform === 'win32') return windows();
  if (process.platform === 'darwin') return mac();
  if (process.platform === 'linux') return linux();
  throw new Error(`no desktop shortcuts on ${process.platform}`);
}

module.exports = { makeShortcut };

if (require.main === module) {
  const auto = process.argv.includes('--auto');
  if (auto && process.env.CI) process.exit(0);
  try {
    console.log(`Made ${makeShortcut()}. Open it to start ${NAME}.`);
  } catch (e) {
    console.log(`Could not make a desktop shortcut (${e.message}). Start it with: npm run live`);
  }
}
