// Shared helpers. No dependencies: only what ships with Node.js 18+.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';
export const HOME = os.homedir();

// Homebrew keeps Node in a folder named after its version, which disappears at the
// next upgrade. Anything saved for later must use the path that stays.
export function nodePath(exec = process.execPath, exists = fs.existsSync) {
  const m = /^(.*)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/.exec(exec);
  if (m) for (const p of [`${m[1]}/opt/${m[2]}/bin/node`, `${m[1]}/bin/node`]) if (exists(p)) return p;
  return exec;
}

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (n) => (s) => (tty ? `\x1b[${n}m${s}\x1b[0m` : String(s));
export const bold = paint(1), dim = paint(2), red = paint(31), green = paint(32), yellow = paint(33);

export function readJson(file, fallback = null) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
  if (!text.trim()) return fallback;
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) {
    throw new Error(`${file} is not valid JSON (${e.message}). Nothing was changed.`);
  }
}

// Write to a temp file, then rename, so a crash can never leave half a file.
export function writeFile(file, text, mode) {
  let target = file;
  try { target = fs.realpathSync(file); } catch { /* new file */ }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  let keep = mode;
  if (keep === undefined) { try { keep = fs.statSync(target).mode & 0o777; } catch { /* new file */ } }
  fs.writeFileSync(tmp, text, keep === undefined ? {} : { mode: keep });
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, target); return; } catch (e) {
      // Windows refuses while another program has the file open for a moment.
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}
export const writeJson = (file, data, mode) => writeFile(file, JSON.stringify(data, null, 2) + '\n', mode);

export function run(cmd, args = [], opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts });
  return { ok: r.status === 0, code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || (r.error && r.error.message) || '').trim() };
}

export const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export function powershell(script, opts = {}) {
  const wrapped = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`;
  return run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(wrapped, 'utf16le').toString('base64')], opts);
}
// PowerShell also ends a quoted string at curly quotes, so those are doubled too.
export const psQuote = (s) => `'${String(s).replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
export const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---- Start at sign-in ------------------------------------------------------
// id: short name such as "pulse". args: arguments after node. keepAlive: restart if it stops.
const label = (id) => `com.jatsrahul.${id}`;
export const agentPlist = (id) => path.join(HOME, 'Library', 'LaunchAgents', `${label(id)}.plist`);

export function autostartOn(id, args, { keepAlive = false, dailyHour = null, logFile, startNow = true } = {}) {
  if (IS_MAC) {
    const plist = agentPlist(id);
    const items = [nodePath(), ...args].map((a) => `    <string>${xml(a)}</string>`).join('\n');
    writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label(id)}</string>
  <key>ProgramArguments</key>
  <array>
${items}
  </array>
  <key>RunAtLoad</key><true/>
${keepAlive ? '  <key>KeepAlive</key><true/>\n' : ''}${dailyHour === null ? '' : `  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${dailyHour}</integer><key>Minute</key><integer>0</integer></dict>\n`}${logFile ? `  <key>StandardErrorPath</key><string>${xml(logFile)}</string>\n` : ''}</dict>
</plist>
`, 0o644);
    const domain = `gui/${process.getuid()}`;
    run('/bin/launchctl', ['bootout', `${domain}/${label(id)}`]);
    if (!startNow) return { ok: true };
    for (let i = 0; i < 10; i++) { // bootout finishes in the background
      const r = run('/bin/launchctl', ['bootstrap', domain, plist]);
      if (r.ok) return r;
      if (i === 9) return r;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
  if (IS_WIN) {
    // A shortcut in the Startup folder needs no administrator rights.
    const inner = `Start-Process -WindowStyle Hidden -FilePath ${psQuote(nodePath())} -ArgumentList ${psQuote(args.map((a) => `"${a}"`).join(' '))}`;
    const enc = Buffer.from(inner, 'utf16le').toString('base64');
    const r = powershell(`$s=(New-Object -ComObject WScript.Shell).CreateShortcut([IO.Path]::Combine([Environment]::GetFolderPath('Startup'),${psQuote(`${id}.lnk`)}));
$s.TargetPath=${psQuote(POWERSHELL)};$s.Arguments=${psQuote(`-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ${enc}`)};$s.WindowStyle=7;$s.Save()
${startNow ? inner : ''}`);
    return r;
  }
  return { ok: false, err: 'Starting at sign-in is only available on Mac and Windows.' };
}

export function autostartOff(id) {
  if (IS_MAC) {
    run('/bin/launchctl', ['bootout', `gui/${process.getuid()}/${label(id)}`]);
    fs.rmSync(agentPlist(id), { force: true });
  }
  if (IS_WIN) powershell(`Remove-Item -Force -ErrorAction SilentlyContinue ([IO.Path]::Combine([Environment]::GetFolderPath('Startup'),${psQuote(`${id}.lnk`)}))`);
}

export function autostartIsOn(id) {
  if (IS_MAC) return fs.existsSync(agentPlist(id));
  if (IS_WIN) return powershell(`Test-Path ([IO.Path]::Combine([Environment]::GetFolderPath('Startup'),${psQuote(`${id}.lnk`)}))`).out === 'True';
  return false;
}

// ---- Uninstall helper: undo what install.sh / install.ps1 set up -----------
// Leaves the data folder itself for the caller to remove.
export function removeFromPath(tool) {
  if (IS_WIN) {
    const bin = path.join(HOME, `.${tool}`, 'bin');
    // The raw value is edited, so entries such as %USERPROFILE%\... stay as they are.
    powershell(`$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)
$p=[string]$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$left=@($p -split ';' | Where-Object { $_ -ne ${psQuote(bin)} }) -join ';'
if($left -ne $p){
  $k.SetValue('Path',$left,$k.GetValueKind('Path'))
  [Environment]::SetEnvironmentVariable('TOOL_PATH_REFRESH','1','User')
  [Environment]::SetEnvironmentVariable('TOOL_PATH_REFRESH',$null,'User')
}
$k.Close()`);
    return;
  }
  for (const rc of ['.zshrc', '.bashrc', '.bash_profile']) {
    const file = path.join(HOME, rc);
    let text; try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const cleaned = text.replace(new RegExp(`\\n?# [^\\n]*\\nexport PATH="\\$HOME/\\.${tool}/bin:\\$PATH"\\n`, 'g'), '');
    if (cleaned !== text) writeFile(file, cleaned);
  }
}

// Removes ~/.tool. On Windows the running node.exe may live inside it, so that
// part is handed to a hidden process that waits for this one to end.
export function removeHomeDir(tool) {
  const dir = path.join(HOME, `.${tool}`);
  if (IS_WIN) {
    const script = `Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue; Start-Sleep 1; Remove-Item -Recurse -Force -ErrorAction SilentlyContinue ${psQuote(dir)}`;
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    powershell(`Start-Process -WindowStyle Hidden -FilePath ${psQuote(POWERSHELL)} -ArgumentList '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}'`);
  } else fs.rmSync(dir, { recursive: true, force: true });
}
