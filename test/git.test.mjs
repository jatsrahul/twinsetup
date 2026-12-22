import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { machine, write, read, exists, tmp, allBytes, FAKE } from './helpers.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1e8 });
async function twoOnGit() {
  const bare = path.join(tmp('remote repo'), 'me.git');
  git(path.dirname(bare), 'init', '--quiet', '--bare', '--initial-branch=main', bare);
  const mac = machine('mac'), win = machine('win');
  await mac.ok('install', '--link', bare);
  await win.ok('install', '--link', bare);
  return { bare, mac, win };
}
// Every object ever committed, so nothing can hide in history.
const history = (bare) => git(bare, 'rev-list', '--all', '--objects').split('\n').filter(Boolean)
  .map((l) => git(bare, 'cat-file', '-p', l.split(' ')[0])).join('\n');

test('through a git repository, with no key anywhere in its history', async () => {
  const { bare, mac, win } = await twoOnGit();
  write(mac.p('.claude', 'CLAUDE.md'), 'hello\n');
  write(mac.desktop(), { mcpServers: { a: { command: 'npx', env: { API_KEY: FAKE.openai }, args: [`--token=${FAKE.github}`] } } });
  await mac.ok('sync', '--yes');
  await win.ok('sync', '--yes');
  assert.equal(read(win.p('.claude', 'CLAUDE.md')), 'hello\n');
  write(win.p('.claude', 'CLAUDE.md'), 'again\n');
  await win.ok('sync', '--yes');
  await mac.ok('sync', '--yes');
  assert.equal(read(mac.p('.claude', 'CLAUDE.md')), 'again\n');
  const all = history(bare) + allBytes(bare).toString('latin1') + allBytes(mac.p('.twinsetup', 'bundle-git')).toString('latin1');
  for (const s of Object.values(FAKE)) assert.ok(!all.includes(s));
});

test('both push at once: the second one merges again and nothing is lost', async () => {
  const { mac, win } = await twoOnGit();
  write(mac.p('.claude', 'commands', 'seed.md'), 's\n');
  await mac.ok('sync', '--yes');
  await win.ok('sync', '--yes');
  write(mac.p('.claude', 'commands', 'from-mac.md'), 'm\n');
  write(win.p('.claude', 'commands', 'from-win.md'), 'w\n');
  // Just before the Mac pushes, Windows gets there first.
  let raced = false;
  const other = [];
  mac.sys.testHook = (stage) => {
    if (stage !== 'before-publish' || raced) return;
    raced = true;
    const clone = win.p('.twinsetup', 'bundle-git');
    git(clone, 'pull', '--quiet');
    write(path.join(clone, 'other.txt'), 'x');
    git(clone, 'add', '-A');
    git(clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'race');
    git(clone, 'push', '--quiet');
    other.push(1);
  };
  const out = await mac.ok('sync', '--yes');
  assert.match(out, /Merging again/);
  delete mac.sys.testHook;
  await win.ok('sync', '--yes');
  await mac.ok('sync', '--yes');
  for (const m of [mac, win]) for (const f of ['seed.md', 'from-mac.md', 'from-win.md']) assert.ok(exists(m.p('.claude', 'commands', f)), `${m.kind} ${f}`);
});

test('a public repository is refused unless you insist, and passwords stay out of addresses', async () => {
  const mac = machine('mac');
  await mac.ok('install');
  mac.public = true;
  assert.match(await mac.run('link', 'https://github.com/me/setup.git'), /PUBLIC/);
  assert.equal(mac.code, 1);
  assert.match(await mac.run('link', 'https://me:abc@github.com/me/setup.git'), /password or token out/);
  assert.match(await mac.ok('status'), /Not linked/);
});
