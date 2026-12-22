// Two imitation computers on one machine: fake homes, a fake system, one shared place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { main, makeContext } from '../lib/app.mjs';

export const tmp = (name = 'ts') => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
export function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2));
}
export const read = (file) => fs.readFileSync(file, 'utf8');
export const json = (file) => JSON.parse(read(file));
export const exists = (file) => fs.existsSync(file);

export const WIN_HOME = 'C:\\Users\\Jo Smíth';
export const FAKE = {
  github: ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_'),
  openai: ['sk', 'proj', 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1'].join('-'),
  plain: ['hunter2', 'correct', 'horse', '42'].join('-'),
};

export function machine(kind, { programs = ['node', 'npx', 'python3', 'python', 'cmd', 'uvx'], user } = {}) {
  const root = tmp(kind);
  const home = path.join(root, user || (kind === 'mac' ? 'maría jo' : 'winhome'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(home, { recursive: true });
  for (const p of programs) write(path.join(bin, p), '');
  const env = { PATH: bin };
  const platform = kind === 'mac' ? 'darwin' : 'win32';
  const homeText = kind === 'mac' ? home : WIN_HOME;
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(kind === 'mac' ? path.join(home, 'Library', 'Application Support', 'Claude') : path.join(home, 'AppData', 'Roaming', 'Claude'), { recursive: true });
  const m = {
    kind, root, home, homeText, output: '', answers: [], notices: [], public: false, auto: false,
    ctx: () => makeContext({ platform, home, homeText, env }),
    p: (...parts) => path.join(home, ...parts),
    desktop: () => (kind === 'mac' ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : path.join(home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json')),
    sys: {
      interactive: false,
      retryMs: 1,
      print: (line = '') => { m.output += `${line}\n`; },
      ask: async () => m.answers.shift() ?? '',
      askHidden: async () => m.answers.shift() ?? '',
      isPublic: async () => m.public,
      notify: (t) => m.notices.push(t),
      autostartOn: () => { m.auto = true; return { ok: true }; },
      autostartOff: () => { m.auto = false; },
      autostartIsOn: () => m.auto,
      removeFromPath: () => {},
      removeHomeDir: () => fs.rmSync(path.join(home, '.twinsetup'), { recursive: true, force: true }),
    },
    async run(...argv) {
      m.output = '';
      m.code = await main(argv, m.ctx(), m.sys);
      return m.output;
    },
    async ok(...argv) {
      await m.run(...argv);
      assert.equal(m.code, 0, `twinsetup ${argv.join(' ')} failed:\n${m.output}`);
      return m.output;
    },
  };
  return m;
}

export async function pair(opts) {
  const mac = machine('mac', opts), win = machine('win', opts);
  const shared = tmp('cloud folder');
  await mac.ok('install', '--link', shared);
  await win.ok('install', '--link', shared);
  return { mac, win, shared, bundle: path.join(shared, 'TwinSetup') };
}

// Every file under a folder with its bytes, to compare before and after.
export function snapshot(dir, skip = /(^|[\\/])\.twinsetup([\\/]|$)/) {
  const out = {};
  const go = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p);
      if (skip.test(rel)) continue;
      if (e.isDirectory()) { out[`${rel}/`] = ''; go(p); }
      else out[rel] = fs.readFileSync(p).toString('base64');
    }
  };
  go(dir);
  return out;
}

export function allBytes(dir) {
  const parts = [];
  const go = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      parts.push(Buffer.from(p));
      if (e.isDirectory()) go(p); else parts.push(fs.readFileSync(p));
    }
  };
  go(dir);
  return Buffer.concat(parts);
}
