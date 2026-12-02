// Windows: puts an "Android Emulator Online" shortcut on the desktop. Opening it starts the server (if it isn't already
// running) and opens it in the browser.   npm run shortcut
const path = require('path');
const { execFileSync } = require('child_process');

if (process.platform !== 'win32') {
  console.log('Desktop shortcuts are made on Windows only. Elsewhere, run "npm run live".');
  process.exit(0);
}
const ROOT = path.join(__dirname, '..');
const ps = `$desktop = [Environment]::GetFolderPath('Desktop')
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
const file = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
  encoding: 'utf8',
  env: {
    ...process.env,
    AEO_NODE: process.execPath,
    AEO_LIVE: path.join(ROOT, 'scripts', 'live.js'),
    AEO_ROOT: ROOT,
    AEO_ICON: path.join(ROOT, 'public', 'assets', 'icon.ico'),
  },
}).trim();
console.log(`Made ${file}. Open it to start Android Emulator Online.`);
