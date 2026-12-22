import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, detokenize } from '../lib/paths.mjs';
import { redactServer, scanText, isSecretName } from '../lib/secrets.mjs';
import { serverToShared, serverToLocal, commandToShared, commandToLocal, widening } from '../lib/portable.mjs';
import { setKey } from '../lib/jsonedit.mjs';
import { makePlan } from '../lib/plan.mjs';
import { findProgram } from '../lib/system.mjs';
import { githubRepo, isGitAddress } from '../lib/transport.mjs';
import { FAKE, WIN_HOME } from './helpers.mjs';

const win = { platform: 'win32', homeText: WIN_HOME };
const mac = { platform: 'darwin', homeText: '/Users/sam' };
const H = '{{TWINSETUP:HOME}}';

test('every spelling of the home folder becomes a token and comes back', () => {
  for (const text of [WIN_HOME, 'C:/Users/Jo Smíth', '/c/Users/Jo Smíth', 'C:\\\\Users\\\\Jo Smíth']) {
    const shared = tokenize(`see ${text}/notes.md today`, win);
    assert.ok(!shared.includes('Smíth'), shared);
    assert.equal(detokenize(shared, win), `see ${text}/notes.md today`);
    assert.equal(detokenize(shared, mac), 'see /Users/sam/notes.md today');
  }
});

test('config paths get the right slashes on each side', () => {
  const shared = tokenize(`${WIN_HOME}\\my code\\a.js`, win, { config: true });
  assert.equal(shared, `${H}/my code/a.js`);
  assert.equal(detokenize(shared, mac, { config: true }), '/Users/sam/my code/a.js');
  assert.equal(detokenize(shared, win, { config: true }), `${WIN_HOME}\\my code\\a.js`);
  assert.equal(tokenize('%USERPROFILE%\\x', win, { config: true }), '{{TWINSETUP:HOME_ENV}}/x');
});

test('text that only looks like the home folder is left alone', () => {
  for (const s of ['/Users/sam2/a', '/Users/sam.smith', '/Users/sam-old', '/mnt/Users/sam', 'x/Users/sam']) assert.equal(tokenize(s, mac), s);
  assert.equal(tokenize('cd /Users/sam. Then', mac), `cd ${H}. Then`);
  assert.equal(tokenize('file:///Users/sam/a', mac), `file://${H}/a`);
  assert.equal(tokenize('--root=/Users/sam', mac), `--root=${H}`);
});

test('npx is wrapped on Windows and plain on Mac, never twice', () => {
  const deps = { which: () => true, exists: () => false };
  const fromWin = serverToShared({ command: 'cmd', args: ['/c', 'npx', '-y', 'pkg'] }, win);
  assert.deepEqual(fromWin, { command: 'npx', args: ['-y', 'pkg'] });
  assert.deepEqual(serverToShared({ command: 'C:\\Program Files\\nodejs\\npx.cmd', args: ['-y', 'pkg'] }, win), fromWin);
  assert.deepEqual(serverToShared({ command: 'cmd.exe', args: ['/C', 'npx -y pkg'] }, win), fromWin);
  assert.deepEqual(serverToLocal(fromWin, mac, null, deps).server, fromWin);
  const onWin = serverToLocal(fromWin, win, null, deps).server;
  assert.deepEqual(onWin, { command: 'cmd', args: ['/c', 'npx', '-y', 'pkg'] });
  assert.deepEqual(serverToShared(onWin, win), fromWin);
});

test('absolute program paths: use the name if found, hold back if not', () => {
  const shared = serverToShared({ command: '/opt/homebrew/bin/uvx', args: ['x'] }, mac);
  assert.equal(shared.command, 'uvx');
  assert.match(serverToLocal(shared, win, null, { which: () => null, exists: () => false }).held, /not on this machine/);
  const keep = serverToLocal(shared, mac, { command: '/opt/homebrew/bin/uvx' }, { which: () => null, exists: () => true });
  assert.equal(keep.server.command, '/opt/homebrew/bin/uvx');
  assert.equal(findProgram('npx', { platform: 'win32', env: { PATH: '/x' }, home: '/h', exists: (p) => p.endsWith('npx.cmd') })?.endsWith('npx.cmd'), true);
});

test('keys are taken out wherever they hide', () => {
  const server = {
    command: 'npx',
    args: ['--api-key', FAKE.plain, `--token=${FAKE.plain}`, '-e', `DB_PASSWORD=${FAKE.plain}`, '--header', `Authorization: Bearer ${FAKE.plain}`,
      `postgres://bob:${FAKE.plain}@db.example.com/x`, FAKE.github],
    env: { OPENAI_API_KEY: FAKE.openai, LOG_LEVEL: 'debug', MAX_TOKENS: '4000', REF: '${MY_TOKEN}' },
    headers: { Authorization: `Bearer ${FAKE.plain}` },
    url: `https://mcp.example.com/s/a8Fk29sLq0ZpX7vT3nBw/sse?api_key=${FAKE.plain}&mode=fast`,
  };
  const { value, secrets } = redactServer('my server', server);
  const text = JSON.stringify(value);
  for (const s of [...Object.values(FAKE), 'a8Fk29sLq0ZpX7vT3nBw']) assert.ok(!text.includes(s), s);
  assert.match(text, /mode=fast/);
  assert.equal(value.env.LOG_LEVEL, 'debug');
  assert.equal(value.env.MAX_TOKENS, '4000');
  assert.equal(value.env.REF, '${MY_TOKEN}');
  assert.ok(secrets.has('my_server.OPENAI_API_KEY'));
  assert.equal(redactServer('my server', value).secrets.size, 0, 'a second pass finds nothing');
  const user = redactServer('s', { url: `https://${FAKE.github}@example.com/x` }).value;
  assert.equal(redactServer('s', user).secrets.size, 0);
});

test('text scanning finds keys and leaves ordinary writing alone', () => {
  assert.equal(scanText(`one\ntoken: ${FAKE.github}`)[0].line, 2);
  assert.equal(scanText(`-----BEGIN ${'RSA PRIVATE'} KEY-----`).length, 1);
  const fine = 'Set API_KEY=your_api_key_here. Use process.env.OPENAI_API_KEY. max_tokens: 4096\nsha256-' + 'aB3'.repeat(15)
    + '\ncommit 0123456789abcdef0123456789abcdef01234567\nsee https://example.com/a/b and claude-3-5-sonnet-20241022';
  assert.deepEqual(scanText(fine), []);
  assert.ok(isSecretName('GITHUB_PAT') && isSecretName('x-api-key') && !isSecretName('AUTHOR') && !isSecretName('PATH'));
});

test('hooks are carried only when their command works on both systems', () => {
  const shared = `${H}/.claude`;
  const ok = commandToShared('python3 ~/.claude/hooks/check.py --fast', mac, shared);
  assert.equal(ok, `python3 "${H}/.claude/hooks/check.py" --fast`);
  assert.equal(commandToLocal(ok, win), 'python "C:/Users/Jo Smíth/.claude/hooks/check.py" --fast');
  for (const bad of ['osascript -e beep', 'afplay x.aiff', 'node /opt/x.js', 'node ~/elsewhere/x.js', 'node -e "1"',
    'node ~/.claude/hooks/a.js; rm -rf ~', 'node ~/.claude/hooks/../../x.js', 'node $HOME/.claude/hooks/a.js', 'node a.js']) {
    assert.equal(commandToShared(bad, mac, shared), null, bad);
  }
});

test('anything that widens permissions is named', () => {
  const out = widening({ allow: ['Read'], deny: ['Bash(rm:*)'] }, { allow: ['Read', 'Bash(*)'], deny: [], defaultMode: 'bypassPermissions' });
  assert.equal(out.length, 3);
  assert.deepEqual(widening({ allow: ['Read'] }, { allow: [], deny: ['x'] }), []);
});

test('editing one key leaves every other byte alone', () => {
  const text = '{\r\n\t"big": 12345678901234567890,\r\n\t"mcpServers": {"a":1},\r\n\t"z": "\\u00e9"\r\n}\r\n';
  const out = setKey(text, 'mcpServers', { b: 2 });
  assert.equal(out.replace(/"mcpServers": \{[\s\S]*?\}/, 'M'), text.replace(/"mcpServers": \{[\s\S]*?\}/, 'M'));
  assert.deepEqual(JSON.parse(out).mcpServers, { b: 2 });
  assert.equal(setKey(setKey('{"a":1}', 'b', 2), 'b', undefined), '{"a":1}');
  assert.equal(setKey('{}', 'a', 1), '{\n  "a": 1\n}');
  assert.deepEqual(JSON.parse(setKey('{"a":1,"b":2}', 'a', undefined)), { b: 2 });
  assert.throws(() => setKey(`{"k": "${FAKE.openai}",`, 'a', 1, 'f.json'), (e) => !e.message.includes('sk-'));
});

test('three way plan', () => {
  const b = (h, history = []) => ({ h, history });
  const run = (base, here, there, tomb) => makePlan({
    base: base ? { x: base } : {}, here: new Map(here ? [['x', here]] : []),
    items: new Map(there ? [['x', there]] : []), tombstones: new Map(tomb ? [['x', tomb]] : []),
  })[0]?.action;
  const it = (hash, history = []) => ({ hash, history });
  assert.equal(run(b('1'), '1', it('2', ['1'])), 'pull');
  assert.equal(run(b('1'), '2', it('1')), 'push');
  assert.equal(run(b('1'), '2', it('3', ['1'])), 'conflict');
  assert.equal(run(null, '1', it('2')), 'conflict');
  assert.equal(run(b('1'), null, it('1')), 'missing', 'deleting here is never a removal');
  assert.equal(run(b('2', ['1']), '2', it('1')), 'push', 'a lost or old shared copy does not undo our change');
  assert.equal(run(b('2', ['1']), '2', it('1', ['2'])), 'pull', 'a real change back is followed');
  assert.equal(run(b('1'), '1', null, it('1')), 'remove');
  assert.equal(run(b('1'), '2', null, it('1')), 'conflict');
});

test('git addresses', () => {
  assert.equal(githubRepo('https://github.com/a/b.git'), 'a/b');
  assert.equal(githubRepo('git@github.com:a/b'), 'a/b');
  assert.equal(githubRepo('https://gitlab.com/a/b'), null);
  assert.ok(isGitAddress('git@host:me/x') && isGitAddress('https://x/y') && !isGitAddress('/nope/folder'));
});
