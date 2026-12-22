// The one place that talks to the operating system. Tests replace it.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { run, powershell, psQuote, autostartOn, autostartOff, autostartIsOn, removeFromPath, removeHomeDir } from './common.mjs';

export function findProgram(name, { platform, env, home, exists = fs.existsSync }) {
  const win = platform === 'win32';
  const exts = win ? ['', '.exe', '.cmd', '.bat', '.com'] : [''];
  const has = (p) => exts.map((e) => p + e).find((f) => exists(f)) || null;
  if (/[\\/]/.test(name)) return has(name);
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  // Sign-in jobs get a short PATH, so look in the usual places too.
  if (!win) dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', path.join(home, '.local', 'bin'), path.join(home, '.cargo', 'bin'));
  dirs.push(path.dirname(process.execPath));
  for (const d of dirs) { const f = has(path.join(d, name)); if (f) return f; }
  return null;
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.on('close', () => resolve(''));
    rl.question(question, (a) => { resolve(a); rl.close(); });
  });
}

function askHidden(question) {
  const input = process.stdin;
  process.stdout.write(question);
  return new Promise((resolve, reject) => {
    let text = '';
    const done = (ok) => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      if (input.isTTY) input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
      if (ok) resolve(text.trim()); else reject(new Error('Cancelled. Nothing was saved.'));
    };
    const onEnd = () => done(true);
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n' || c === '\u0004') return done(true);
        if (c === '\u0003') return done(false);
        if (c === '\u007f' || c === '\b') text = text.slice(0, -1);
        else if (c >= ' ') text += c;
      }
    };
    if (input.isTTY) input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('data', onData);
    input.on('end', onEnd);
    input.resume();
  });
}

// Is this GitHub repository readable by anyone? true, false, or null when unknown.
async function isPublic(repo) {
  try {
    const r = await fetch(`https://github.com/${repo}.git/info/refs?service=git-upload-pack`, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
    if (r.status === 200) return true;
    if (r.status === 401 || r.status === 403 || r.status === 404) return false;
    return null;
  } catch { return null; }
}

function notify(message) {
  if (process.platform === 'darwin') {
    run('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "TwinSetup"', '-e', 'end run', message]);
  } else if (process.platform === 'win32') {
    powershell(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $n=New-Object Windows.Forms.NotifyIcon; $n.Icon=[Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(8000,'TwinSetup',${psQuote(message)},'Info'); Start-Sleep 8; $n.Dispose()`);
  }
}

export const realSystem = () => ({
  interactive: !!(process.stdin.isTTY && process.stdout.isTTY),
  print: (line = '') => process.stdout.write(`${line}\n`),
  ask,
  askHidden,
  isPublic,
  notify,
  autostartOn: (args, logFile) => autostartOn('twinsetup', args, { startNow: false, logFile }),
  autostartOff: () => autostartOff('twinsetup'),
  autostartIsOn: () => autostartIsOn('twinsetup'),
  removeFromPath: () => removeFromPath('twinsetup'),
  removeHomeDir: () => removeHomeDir('twinsetup'),
});
