// End to end on the real system, with two throwaway home folders sharing one folder:
// install, link, sync, check the files, undo, uninstall, check everything is put back.
// It runs the real installer. On Windows that edits your user PATH and puts it back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { snapshot, write, read, json, exists } from './helpers.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WIN = process.platform === 'win32';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ts e2e ')));
const shared = path.join(root, 'shared folder');
fs.mkdirSync(shared);

function home(name) {
  const h = path.join(root, name);
  const env = { ...process.env, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local') };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  const desktop = WIN ? path.join(env.APPDATA, 'Claude') : process.platform === 'darwin'
    ? path.join(h, 'Library', 'Application Support', 'Claude') : path.join(h, '.config', 'Claude');
  fs.mkdirSync(desktop, { recursive: true });
  fs.mkdirSync(path.join(h, '.claude'));
  for (const rc of ['.zshrc', '.bashrc']) write(path.join(h, rc), '# mine\n');
  return {
    h, env, desktop: path.join(desktop, 'claude_desktop_config.json'), p: (...a) => path.join(h, ...a),
    install() {
      const [cmd, args] = WIN ? ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(repo, 'install.ps1')]]
        : ['bash', [path.join(repo, 'install.sh')]];
      execFileSync(cmd, [...args, '--link', shared], { env, stdio: 'inherit' });
    },
    run(...args) {
      const out = execFileSync(process.execPath, [path.join(h, '.twinsetup', 'app', 'cli.mjs'), ...args], { env, encoding: 'utf8' });
      console.log(`--- ${name}: twinsetup ${args.join(' ')}\n${out}`);
      return out;
    },
  };
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const without = (snap, ...names) => Object.fromEntries(Object.entries(snap).filter(([k]) => !names.some((n) => k.split(path.sep).join('/').startsWith(n))));

const a = home('first home');
const b = home('second home');
write(a.p('.claude', 'CLAUDE.md'), `Notes are in ${a.h}${path.sep}notes\n`);
write(a.p('.claude', 'skills', 'hello', 'SKILL.md'), '---\nname: hello\n---\nSay hello.\n');
write(a.p('.codex', 'AGENTS.md'), 'Be brief.\n');
write(a.desktop, { mcpServers: { demo: { command: 'node', args: [path.join(a.h, 'server.js')] } } });
write(a.p('server.js'), '');
write(b.p('server.js'), '');
const before = { a: snapshot(a.h, /^$/), b: snapshot(b.h, /^$/) };

a.install();
b.install();
assert.ok(exists(a.p('.twinsetup', 'bin', WIN ? 'twinsetup.cmd' : 'twinsetup')));
a.run('sync', '--yes');
assert.ok(exists(path.join(shared, 'TwinSetup', 'manifest.json')));

const clean = snapshot(b.h);
b.run('sync', '--yes');
assert.equal(read(b.p('.claude', 'CLAUDE.md')), `Notes are in ${b.h}${path.sep}notes\n`);
assert.ok(exists(b.p('.claude', 'skills', 'hello', 'SKILL.md')));
assert.equal(read(b.p('.codex', 'AGENTS.md')), 'Be brief.\n');
assert.deepEqual(json(b.desktop).mcpServers.demo.args, [path.join(b.h, 'server.js')]);
assert.match(b.run('sync', '--yes'), /Nothing to copy/);

b.run('undo');
assert.deepEqual(snapshot(b.h), clean, 'undo puts the second home back exactly');
b.run('sync', '--yes');

if (WIN || process.platform === 'darwin') {
  a.run('auto', 'on');
  assert.match(a.run('status'), /Sign-in sync: on/);
  a.run('auto', 'off');
  assert.match(a.run('status'), /Sign-in sync: off/);
}

a.run('uninstall');
b.run('uninstall');
if (WIN) sleep(10000);
assert.ok(!exists(a.p('.twinsetup')) && !exists(b.p('.twinsetup')), 'the TwinSetup folder is gone');

// macOS and Windows may add their own folders to a new home while programs run.
const system = ['Library/Caches', 'Library/Preferences', 'Library/LaunchAgents', 'Library/Logs', 'AppData/Local/Microsoft', 'AppData/Roaming/Microsoft', '.cache', '.npm', '.local'];
const after = { a: snapshot(a.h, /^$/), b: snapshot(b.h, /^$/) };
const added = (x, y) => Object.keys(without(y, ...system)).filter((k) => !(k in x) && !k.endsWith(path.sep)).map((k) => k.split(path.sep).join('/')).sort();
for (const n of ['a', 'b']) {
  for (const [k, v] of Object.entries(before[n])) if (!k.endsWith(path.sep)) assert.equal(after[n][k], v, `${n}: ${k} changed`);
}
assert.deepEqual(added(before.a, after.a), []);
const desktopRel = path.relative(b.h, b.desktop).split(path.sep).join('/');
assert.deepEqual(added(before.b, after.b), ['.claude/CLAUDE.md', '.claude/skills/hello/SKILL.md', '.codex/AGENTS.md', desktopRel].sort());
fs.rmSync(root, { recursive: true, force: true });
console.log('End to end check passed.');
