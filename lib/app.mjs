// The commands. Takes a context (which computer) and a system (how to talk to it).
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './common.mjs';
import { scan, prepare, itemHash, blockedReason, validId, serverTarget, readText } from './machine.mjs';
import { loadBundle, writeBundle, putItem, removeItem, conflictCopies, itemFiles } from './bundle.mjs';
import { makePlan, isSkipped } from './plan.mjs';
import { applyOps, restore, listBackups, markUndone, readJournal, lock } from './backup.mjs';
import { isGitAddress, githubRepo, gitTransport, folderTransport } from './transport.mjs';
import { findProgram } from './system.mjs';
import { redactServer, scanBytes, placeholderNames } from './secrets.mjs';
import { collapse } from './paths.mjs';
import { describeServer, hookCommands, widening, frontmatterPowers, cleanText, stable } from './portable.mjs';

export const VERSION = '1.0.0';

export function makeContext({ platform = process.platform, home, homeText, env = process.env } = {}) {
  const dataDir = path.join(home, '.twinsetup');
  let saved = {};
  try { saved = readJson(path.join(dataDir, 'config.json'), {}) || {}; } catch { /* reported when it is next read */ }
  // The sign-in job does not see your shell settings, so custom folders are remembered.
  const claudeCustom = env.CLAUDE_CONFIG_DIR || saved.claudeDir;
  const claudeDir = path.resolve(claudeCustom || path.join(home, '.claude'));
  return {
    platform, home, homeText: homeText || home, env, dataDir, claudeDir,
    claudeJson: claudeCustom ? path.join(claudeDir, '.claude.json') : path.join(home, '.claude.json'),
    settingsFile: path.join(claudeDir, 'settings.json'),
    codexDir: path.resolve(env.CODEX_HOME || saved.codexDir || path.join(home, '.codex')),
    custom: { claudeDir: claudeCustom || undefined, codexDir: env.CODEX_HOME || saved.codexDir || undefined },
  };
}

const HELP = `TwinSetup ${VERSION}: keep your Claude and Codex setup the same on two computers.

  twinsetup link <folder or git address>   choose where the shared copy lives
  twinsetup status                         what is different, in plain words
  twinsetup sync [--yes] [--dry-run]       preview, then copy both ways
  twinsetup push | pull                    copy one way only
  twinsetup conflicts                      list items changed on both computers
  twinsetup resolve <id> --mine|--theirs   choose which version wins
  twinsetup key <NAME>                     give this computer a key (typed hidden)
  twinsetup skip <id> | include <id>       leave an item out, or bring it back
  twinsetup remove <id>                    remove an item from both computers
  twinsetup undo                           put back what the last change replaced
  twinsetup auto on|off                    sync safe changes when you sign in
  twinsetup unlink | uninstall             stop sharing, or remove TwinSetup

Options: --yes (do not ask), --dry-run, --allow-public (for link),
         --delete-backups (for uninstall), --help, --version`;

const FLAGS = new Set(['--yes', '--dry-run', '--auto', '--mine', '--theirs', '--allow-public', '--help', '--version', '--delete-backups']);
function parseArgs(argv) {
  const args = [], flags = new Set();
  let link = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--link') { link = argv[++i]; if (!link) throw new Error('--link needs a folder or git address after it.'); }
    else if (a.startsWith('--link=')) link = a.slice(7);
    else if (a === '-h') flags.add('--help');
    else if (a === '-v') flags.add('--version');
    else if (a === '-y') flags.add('--yes');
    else if (a.startsWith('--')) { if (!FLAGS.has(a)) throw new Error(`Unknown option ${a}. Run  twinsetup --help`); flags.add(a); }
    else args.push(a);
  }
  return { command: args.shift(), args, flags, link };
}

// ---- config and state -------------------------------------------------------
const configFile = (ctx) => path.join(ctx.dataDir, 'config.json');
const stateFile = (ctx) => path.join(ctx.dataDir, 'state.json');
const keysFile = (ctx) => path.join(ctx.dataDir, 'keys.json');
export const loadConfig = (ctx) => ({ link: null, skip: [], ...(readJson(configFile(ctx), {}) || {}) });
const saveConfig = (ctx, config) => writeJson(configFile(ctx), { ...config, ...ctx.custom }, 0o600);
const loadState = (ctx) => ({ base: {}, undone: {}, pending: null, ...(readJson(stateFile(ctx), {}) || {}) });
const saveState = (ctx, state) => writeJson(stateFile(ctx), state, 0o600);
const loadKeys = (ctx) => readJson(keysFile(ctx), {}) || {};

function depsFor(ctx) {
  // In tests the computer being imitated spells its home folder differently.
  const real = (p) => (ctx.homeText !== ctx.home && p.toLowerCase().startsWith(ctx.homeText.toLowerCase())
    ? ctx.home + p.slice(ctx.homeText.length).replace(/\\/g, '/') : p);
  const exists = (p) => fs.existsSync(real(p));
  return { keys: loadKeys(ctx), exists, which: (name) => findProgram(name, { platform: ctx.platform, env: ctx.env, home: ctx.home, exists }) };
}

function transportFor(ctx, config) {
  if (!config.link) throw new Error('No shared place yet. Run  twinsetup link <folder or git address>');
  return config.link.type === 'git' ? gitTransport(config.link.place, path.join(ctx.dataDir, 'bundle-git')) : folderTransport(config.link.dir);
}

// Forget that the items in a change that was put back were ever agreed.
function rewind(state, journal) {
  for (const [id, was] of Object.entries(journal.base || {})) {
    // Remember what was undone, so the sign-in sync does not bring it straight back.
    if (state.base[id]) state.undone[id] = state.base[id].h;
    if (was) state.base[id] = was; else delete state.base[id];
  }
}

// A crash halfway through leaves a marker: put that change back before doing anything.
function recover(ctx, sys) {
  const state = loadState(ctx);
  if (!state.pending) return;
  if (fs.existsSync(path.join(state.pending, 'journal.json'))) {
    rewind(state, restore(ctx, state.pending));
    markUndone(state.pending);
    sys.print('The last change did not finish, so it was put back first.');
  }
  state.pending = null;
  saveState(ctx, state);
}

function look(ctx, config, state, transport) {
  transport.refresh();
  const bundle = loadBundle(transport.dir, ctx);
  if (bundle.fresh && config.link.type === 'folder' && Object.keys(state.base).length) {
    throw new Error('The shared copy has gone missing from your shared folder. Wait for your cloud folder to finish. If you removed it on purpose, run  twinsetup unlink  and link again. Nothing was changed.');
  }
  const scanned = scan(ctx);
  const here = new Map([...scanned.items].map(([id, item]) => [id, itemHash(item)]));
  const plan = makePlan({ base: state.base, here, items: bundle.items, tombstones: bundle.tombstones, skip: config.skip, blocked: (id) => blockedReason(scanned, id) });
  // Work out now what cannot be written here, so the preview is honest.
  const deps = depsFor(ctx);
  for (const step of plan) {
    if (step.action !== 'pull' && !(step.action === 'conflict' && !step.removed)) continue;
    const p = prepare(ctx, scanned, step.id, bundle.items.get(step.id), deps);
    if (p.held) { step.held = p.held; step.needs = p.needs; }
  }
  return { bundle, scanned, plan, here };
}

// Why a change must be seen by a person, and what to show for it.
function review(ctx, world, step) {
  const lines = [];
  let risky = false;
  const item = world.bundle.items.get(step.id);
  const local = world.scanned.items.get(step.id);
  if (!item) return { lines, risky: step.action === 'remove' };
  if (step.id.startsWith('mcp/')) { risky = true; lines.push(describeServer(item.value)); }
  else if (step.id === 'claude/settings/hooks') { risky = true; lines.push(...hookCommands(item.value).map((c) => `runs on ${c}`)); }
  else if (step.id === 'claude/settings/statusLine') { risky = true; lines.push(cleanText(`runs: ${item.value.command}`)); }
  else if (step.id === 'claude/settings/permissions') {
    const same = (v) => (v === undefined ? v : JSON.parse(collapse(stable(v))));
    const wider = widening(same(local?.value), same(item.value));
    if (wider.length) { risky = true; lines.push(...wider); }
  } else if (step.id === 'claude/settings/enabledPlugins' || step.id === 'claude/settings/extraKnownMarketplaces') {
    risky = true; lines.push(cleanText(`plugins can run programs: ${JSON.stringify(item.value)}`));
  } else if (step.id.startsWith('claude/hooks/')) { risky = true; lines.push('a script that a hook runs'); }
  else if (step.id.startsWith('claude/env/')) { risky = true; lines.push(cleanText(`sets ${step.id.slice(11)} to ${item.value}`)); }
  else if (item.type === 'files') {
    // A script that a hook or the status line on this computer already runs.
    const run = /^claude\/(skills\/[^/]+)/.exec(step.id)?.[1];
    if (run && (readText(ctx.settingsFile) || '').replace(/\\+/g, '/').includes(`/${run}/`)) {
      risky = true; lines.push('a hook or status line here runs a file from this skill');
    }
    for (const [rel, f] of item.files) {
      if (!/\.md$/i.test(rel)) continue;
      const now = frontmatterPowers(f.data.toString('utf8'));
      const mine = local?.files.get(rel) || (local?.files.size === 1 && item.files.size === 1 ? [...local.files.values()][0] : null);
      if (now && now !== (mine ? frontmatterPowers(mine.data.toString('utf8')) : '')) { risky = true; lines.push(cleanText(`${rel} header grants: ${now}`)); }
    }
  }
  return { lines, risky };
}

const WHERE = (ctx) => (ctx.platform === 'win32' ? 'this PC' : 'this Mac');
const quoted = (id) => (/^[\w./\-]+$/.test(id) ? id : `"${cleanText(id)}"`);

function show(ctx, sys, world, { direction = 'both', verbose = true } = {}) {
  const { plan } = world;
  const by = (a) => plan.filter((s) => s.action === a);
  const section = (title, steps, detail) => {
    if (!steps.length) return;
    sys.print(`\n${title}`);
    for (const s of steps) {
      sys.print(`  ${cleanText(s.id)}`);
      for (const line of detail ? detail(s) : []) sys.print(`      ${line}`);
    }
  };
  const pulls = by('pull').filter((s) => !s.held);
  const info = new Map([...pulls, ...by('remove')].map((s) => [s.id, review(ctx, world, s)]));
  const isNew = (s) => !s.here;
  if (direction !== 'pull') section(`From ${WHERE(ctx)} to the shared copy:`, by('push'));
  if (direction !== 'push') {
    section(`Will be added to ${WHERE(ctx)}:`, pulls.filter((s) => isNew(s) && !info.get(s.id).risky));
    section(`Will be updated on ${WHERE(ctx)}:`, pulls.filter((s) => !isNew(s) && !info.get(s.id).risky));
    section('PLEASE CHECK. These run programs or allow more than before:', pulls.filter((s) => info.get(s.id).risky), (s) => [isNew(s) ? '(new)' : '(changed)', ...info.get(s.id).lines]);
    section('Removed on the other computer. Your copy here will move to the backup folder:', by('remove'));
    section('Held back:', by('pull').filter((s) => s.held), (s) => [cleanText(s.held)]);
  }
  section('Changed on both computers. Neither side is touched:', by('conflict'), (s) => [
    ...(s.removed ? ['removed there, changed here'] : []),
    ...(s.removed || s.held ? [] : review(ctx, world, { ...s, action: 'pull' }).lines.map((l) => `theirs: ${l}`)),
    `choose with:  twinsetup resolve ${quoted(s.id)} --mine   or  --theirs`]);
  section(`Missing on ${WHERE(ctx)} (not treated as a removal):`, by('missing'), (s) => [`to remove it everywhere:  twinsetup remove ${quoted(s.id)}`, `to bring it back:  twinsetup resolve ${quoted(s.id)} --theirs`]);
  if (verbose) {
    const stays = new Map(by('stays').map((s) => [s.id, s.why]));
    for (const [id, why] of world.scanned.blocked) stays.set(id, why);
    section('Not copied:', [...stays].sort().map(([id, why]) => ({ id, why })), (s) => [cleanText(s.why)]);
    for (const n of new Set(world.scanned.notes)) sys.print(cleanText(n));
  }
  return info;
}

function reportCopies(sys, transport) {
  const copies = conflictCopies(transport.dir);
  if (copies.length) sys.print(`\nYour cloud folder made duplicate files. TwinSetup ignores them:\n${copies.map((c) => `  ${cleanText(c)}`).join('\n')}`);
}

// ---- the sync itself --------------------------------------------------------
// Last check before anything leaves: look through every byte that will be written.
export function safetyNet(bundle, knownSecrets) {
  for (const [id, item] of bundle.items) {
    let leak = false;
    if (id.startsWith('mcp/')) leak = redactServer(id.split('/').slice(2).join('/'), item.value).secrets.size > 0;
    for (const [rel, f] of itemFiles(item)) {
      if (item.type === 'files' && scanBytes(f.data).length) leak = true;
      for (const secret of knownSecrets) if (f.data.includes(secret) || rel.includes(secret) || id.includes(secret)) leak = true;
    }
    if (leak) throw new Error(`Stopped: ${cleanText(id)} still holds what looks like a key. Nothing was sent. Take the key out, or run  twinsetup skip ${quoted(id)}  on the computer that has it.`);
  }
}

// wanted: Map id -> { action: 'push'|'pull'|'remove'|'tombstone', here, there }
function execute(ctx, sys, config, transport, wanted) {
  const deps = depsFor(ctx);
  let world;
  for (let attempt = 0; ; attempt++) {
    world = look(ctx, config, loadState(ctx), transport);
    const { bundle, scanned } = world;
    let changed = false;
    for (const [id, w] of wanted) {
      if (w.action === 'push' && world.here.get(id) === w.here && bundle.items.get(id)?.hash === w.there) { putItem(bundle, scanned.items.get(id)); changed = true; }
      if (w.action === 'tombstone' && bundle.items.get(id)?.hash === w.there) { removeItem(bundle, id); changed = true; }
    }
    if (!changed) break;
    safetyNet(bundle, [...scanned.secrets, ...Object.values(deps.keys).map((k) => k.value)].filter((s) => s.length >= 8));
    writeBundle(transport.dir, bundle);
    sys.testHook?.('before-publish');
    if (transport.publish() === 'ok') break;
    if (attempt >= 3) throw new Error('The shared repository kept changing. Try again in a minute. Nothing was changed on this computer.');
    sys.print('The other computer saved at the same moment. Merging again.');
  }

  const { bundle, scanned } = world;
  const state = loadState(ctx);
  const ops = [], pulled = [], removed = [], held = [], skipped = [];
  for (const [id, w] of wanted) {
    const item = bundle.items.get(id);
    if (w.action === 'push') { if (item?.hash !== w.here) skipped.push(id); continue; }
    if (w.action === 'tombstone' && item) { skipped.push(id); continue; }
    if (world.here.get(id) !== w.here || (w.action === 'pull' && item?.hash !== w.there) || (w.action === 'remove' && !bundle.tombstones.has(id))) { skipped.push(id); continue; }
    if (w.action !== 'pull' && !w.here) continue;
    const p = prepare(ctx, scanned, id, w.action === 'pull' ? item : null, deps);
    if (p.held) { held.push([id, p.held]); continue; }
    ops.push(...p.ops);
    (w.action === 'pull' ? pulled : removed).push(id);
  }
  const baseBefore = Object.fromEntries([...pulled, ...removed].map((id) => [id, state.base[id] ?? null]));
  const backup = applyOps(ctx, ops, {
    baseBefore,
    label: removed.length ? 'removal' : 'sync',
    onPending: (dir) => { state.pending = dir; saveState(ctx, state); },
    testHook: sys.testHook,
  });

  const after = scan(ctx);
  for (const [id, item] of bundle.items) {
    const local = after.items.get(id);
    // "pulled": written, but another program may read it back a little differently.
    if ((local && itemHash(local) === item.hash) || pulled.includes(id)) {
      state.base[id] = { h: item.hash, history: item.history };
      delete state.undone[id];
    }
  }
  for (const id of bundle.tombstones.keys()) if (!after.items.has(id)) delete state.base[id];
  state.pending = null;
  saveState(ctx, state);
  return { pulled, removed, held, skipped, backup };
}

async function yes(sys, flags, question) {
  if (flags.has('--yes')) return true;
  if (!sys.interactive) return false;
  return /^y(es)?$/i.test((await sys.ask(`${question} [y/N] `)).trim());
}

async function doSync(ctx, sys, flags, direction) {
  const config = loadConfig(ctx);
  const transport = transportFor(ctx, config);
  if (!flags.has('--dry-run')) await refusePublic(ctx, sys, config);
  const world = look(ctx, config, loadState(ctx), transport);
  const info = show(ctx, sys, world, { direction });
  reportCopies(sys, transport);

  const plain = new Map(), risky = new Map(), removals = new Map();
  for (const s of world.plan) {
    const w = { here: s.here, there: s.there, action: s.action };
    if (s.action === 'push' && direction !== 'pull') plain.set(s.id, w);
    if (s.action === 'pull' && !s.held && direction !== 'push') (info.get(s.id).risky ? risky : plain).set(s.id, w);
    if (s.action === 'remove' && direction !== 'push') removals.set(s.id, w);
  }
  const total = plain.size + risky.size + removals.size;
  if (flags.has('--dry-run')) { sys.print(total ? '\nDry run: nothing was changed.' : '\nNothing to copy.'); return 0; }

  const wanted = new Map();
  if (!total) sys.print('\nNothing to copy.');
  else {
    if (plain.size && await yes(sys, flags, `\nCopy the ${plain.size} ordinary change(s)?`)) for (const e of plain) wanted.set(...e);
    if (risky.size && await yes(sys, flags, `Also apply the ${risky.size} change(s) marked PLEASE CHECK?`)) for (const e of risky) wanted.set(...e);
    if (removals.size && await yes(sys, flags, `Move the ${removals.size} removed item(s) to the backup folder?`)) for (const e of removals) wanted.set(...e);
    if (!wanted.size) {
      sys.print(sys.interactive ? 'Nothing was changed.' : 'Nothing was changed. Run the command again with --yes to go ahead.');
      return sys.interactive ? 0 : 2;
    }
  }
  // With nothing wanted this still records what is already the same on both.
  const result = execute(ctx, sys, config, transport, wanted);
  saveState(ctx, { ...loadState(ctx), synced: true });
  for (const [id, why] of result.held) sys.print(`Held back ${cleanText(id)}: ${cleanText(why)}`);
  for (const id of result.skipped) sys.print(`${cleanText(id)} changed while you were deciding, so it was left alone. Run the command again.`);
  if (wanted.size) {
    sys.print(`\nDone. ${wanted.size - result.held.length - result.skipped.length} item(s) copied.${result.backup ? ' To put this computer back:  twinsetup undo' : ''}`);
    if (result.pulled.some((id) => id.startsWith('mcp/'))) sys.print('Restart Claude to load the new servers.');
  }
  return 0;
}

async function autoSync(ctx, sys) {
  const config = loadConfig(ctx);
  if (!config.link) return 0;
  const transport = transportFor(ctx, config);
  await refusePublic(ctx, sys, config);
  const state = loadState(ctx);
  let world;
  for (let i = 0; !world; i++) {
    // Right after sign-in the network or the cloud folder may not be ready yet.
    try { world = look(ctx, config, state, transport); } catch (e) {
      if (i >= 3) throw e;
      await new Promise((resolve) => setTimeout(resolve, sys.retryMs ?? 30000));
    }
  }
  const wanted = new Map();
  let waiting = 0;
  const first = !state.synced; // the first sync is always done by hand
  for (const s of world.plan) {
    const w = { here: s.here, there: s.there, action: s.action };
    if (s.action === 'push' && !first) wanted.set(s.id, w);
    else if (s.action === 'pull' && !first && !s.held && !review(ctx, world, s).risky && state.undone[s.id] !== s.there) wanted.set(s.id, w);
    else if (['push', 'pull', 'conflict', 'remove'].includes(s.action)) waiting++;
  }
  const result = execute(ctx, sys, config, transport, wanted);
  waiting += result.held.length + result.skipped.length;
  sys.print(`${new Date().toISOString()} copied ${wanted.size - result.held.length - result.skipped.length}, waiting ${waiting}`);
  if (waiting) sys.notify(`${waiting} change(s) are waiting for you. Run: twinsetup status`);
  return 0;
}

// ---- link -------------------------------------------------------------------
export function cloudFolders(ctx) {
  const h = ctx.home;
  const list = (dir, re) => { try { return fs.readdirSync(dir).filter((n) => re.test(n)).map((n) => path.join(dir, n)); } catch { return []; } };
  const found = [];
  if (ctx.platform === 'darwin') {
    found.push(path.join(h, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'));
    for (const d of list(path.join(h, 'Library', 'CloudStorage'), /^(OneDrive|Dropbox|GoogleDrive)/i)) {
      found.push(/GoogleDrive/i.test(d) && fs.existsSync(path.join(d, 'My Drive')) ? path.join(d, 'My Drive') : d);
    }
  } else {
    if (ctx.env.OneDrive) found.push(ctx.env.OneDrive);
    found.push(path.join(h, 'iCloudDrive'));
  }
  found.push(...list(h, /^(OneDrive( - .*)?|Dropbox|Google Drive|My Drive)$/i));
  return [...new Set(found)].filter((d) => fs.existsSync(d));
}

function explainChoices(ctx, sys) {
  sys.print('\nTwinSetup needs a place both computers can see. Two choices:');
  sys.print('  1. A folder in iCloud Drive, OneDrive, Dropbox, Google Drive or a network share');
  sys.print('  2. A PRIVATE git repository of your own (for example on GitHub)');
  const found = cloudFolders(ctx);
  if (found.length) {
    sys.print('\nCloud folders found on this computer. To use one, run:');
    for (const f of found) sys.print(`  twinsetup link "${f}"`);
  } else sys.print('\nNo cloud folder was found on this computer. For a folder:\n  twinsetup link "<folder>"');
  sys.print('For a private repository:\n  twinsetup link https://github.com/<you>/<private-repo>.git');
}

async function refusePublic(ctx, sys, config) {
  if (config.link?.type !== 'git' || config.link.allowPublic) return;
  const repo = githubRepo(config.link.place);
  if (!repo) return;
  const open = await sys.isPublic(repo);
  if (open === true) throw new Error(`${repo} is a PUBLIC repository. Anyone could read your prompts and settings. Make it private on GitHub and try again, or link with --allow-public if you really mean it.`);
  if (open === null) sys.print('Could not check whether this repository is private. Please check it yourself.');
}

async function doLink(ctx, sys, place, flags) {
  if (!place) { explainChoices(ctx, sys); return 1; }
  const config = loadConfig(ctx);
  let link;
  if (isGitAddress(place)) {
    if (/^https?:\/\/[^/]*:[^/]*@/i.test(place) || /^https?:\/\/(?:gh[pousr]_|github_pat_)/i.test(place)) throw new Error('Leave the password or token out of the address. Sign in with git instead.');
    const address = /^[a-z]+:\/\/|^[\w.\-]+@/i.test(place) ? place : path.resolve(place);
    link = { type: 'git', place: address, allowPublic: flags.has('--allow-public') || undefined };
    await refusePublic(ctx, sys, { link });
  } else {
    const folder = path.resolve(place.replace(/^~(?=$|[\\/])/, () => ctx.home));
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error(`${folder} is not a folder on this computer. Create it first, or check the spelling.`);
    for (const own of [ctx.claudeDir, ctx.codexDir, ctx.dataDir]) {
      if (folder === own || folder.startsWith(own + path.sep)) throw new Error('The shared folder cannot be inside the Claude, Codex or TwinSetup folders.');
    }
    const dir = path.basename(folder) === 'TwinSetup' || fs.existsSync(path.join(folder, 'manifest.json')) && fs.existsSync(path.join(folder, 'files')) ? folder : path.join(folder, 'TwinSetup');
    link = { type: 'folder', place: folder, dir };
  }
  const changed = config.link?.place !== link.place;
  const transport = transportFor(ctx, { link });
  transport.refresh();
  loadBundle(transport.dir, ctx);
  if (link.type === 'folder') fs.mkdirSync(link.dir, { recursive: true });
  saveConfig(ctx, { ...config, link });
  if (changed) saveState(ctx, { base: {}, undone: {}, pending: null });
  sys.print(`Linked to ${link.place}`);
  sys.print('The shared copy holds your prompts and settings, so keep that place private.');
  sys.print('Next:  twinsetup sync   (it shows everything before doing it)');
  return 0;
}

// ---- other commands ---------------------------------------------------------
function doStatus(ctx, sys, onlyConflicts) {
  const config = loadConfig(ctx);
  if (!config.link) { sys.print('Not linked yet.'); explainChoices(ctx, sys); return 0; }
  const transport = transportFor(ctx, config);
  const world = look(ctx, config, loadState(ctx), transport);
  if (onlyConflicts) {
    const only = { ...world, plan: world.plan.filter((s) => s.action === 'conflict') };
    if (only.plan.length) show(ctx, sys, only, { verbose: false }); else sys.print('No conflicts.');
    return 0;
  }
  sys.print(`Shared place: ${config.link.place}`);
  sys.print(`Same on both: ${world.plan.filter((s) => s.action === 'same').length} item(s).`);
  show(ctx, sys, world);
  if (config.skip.length) sys.print(`\nSkipped by you: ${config.skip.map(cleanText).join(', ')}`);
  if (world.plan.every((s) => s.action === 'same' || s.action === 'stays')) sys.print('\nEverything that can be shared is the same.');
  sys.print(`\nSign-in sync: ${sys.autostartIsOn() ? 'on' : 'off'}`);
  sys.print('Codex config.toml is never copied.');
  reportCopies(sys, transport);
  return 0;
}

async function doResolve(ctx, sys, id, flags) {
  const mine = flags.has('--mine');
  if (!id || mine === flags.has('--theirs')) throw new Error('Use:  twinsetup resolve <id> --mine   or   --theirs');
  const config = loadConfig(ctx);
  const transport = transportFor(ctx, config);
  await refusePublic(ctx, sys, config);
  const world = look(ctx, config, loadState(ctx), transport);
  const step = world.plan.find((s) => s.id === id);
  if (!step || !['conflict', 'missing', 'pull', 'push', 'remove'].includes(step.action)) throw new Error(`There is nothing to choose for ${cleanText(id)}. See  twinsetup status`);
  const w = { here: step.here, there: step.there };
  const gone = step.removed || step.action === 'remove';
  if (mine) {
    if (!step.here) throw new Error(`${cleanText(id)} is not on this computer. Use --theirs to bring it back, or  twinsetup remove ${quoted(id)}`);
    const r = execute(ctx, sys, config, transport, new Map([[id, { ...w, action: 'push' }]]));
    if (r.skipped.length) throw new Error('It changed while this ran. Try again.');
    sys.print(`Kept this computer's version of ${cleanText(id)} and saved it to the shared copy.`);
    return 0;
  }
  if (step.held) throw new Error(`Cannot use theirs yet. ${cleanText(step.held)}`);
  if (!gone && !step.there) throw new Error(`The shared copy has no version of ${cleanText(id)}.`);
  const info = gone ? { lines: [], risky: false } : review(ctx, world, { ...step, action: 'pull' });
  for (const l of info.lines) sys.print(`  ${l}`);
  if (info.risky && !await yes(sys, flags, 'Apply this? It runs programs or allows more than before.')) {
    sys.print('Nothing was changed. Add --yes to go ahead.');
    return 2;
  }
  const r = execute(ctx, sys, config, transport, new Map([[id, { ...w, action: gone ? 'remove' : 'pull' }]]));
  for (const [, why] of r.held) sys.print(cleanText(why));
  const failed = r.held.length || r.skipped.length;
  sys.print(failed ? 'Nothing was changed.' : `Used the shared version of ${cleanText(id)}. To put it back:  twinsetup undo`);
  return failed ? 1 : 0;
}

async function doKey(ctx, sys, name, extra, flags) {
  if (!name) throw new Error('Use:  twinsetup key <NAME>   (the name is shown by  twinsetup status)');
  if (extra.length) throw new Error('Do not put the key on the command line. Run  twinsetup key <NAME>  and type it when asked.');
  const config = loadConfig(ctx);
  const transport = transportFor(ctx, config);
  transport.refresh();
  const bundle = loadBundle(transport.dir, ctx);
  const users = [...bundle.items.values()].filter((i) => i.type === 'json' && i.id.startsWith('mcp/') && placeholderNames(i.value).includes(name));
  if (!users.length) throw new Error(`Nothing in the shared copy asks for a key called ${cleanText(name)}.`);
  const value = await sys.askHidden(`Key for ${cleanText(name)} (typing is hidden): `);
  if (!value) throw new Error('No key was typed. Nothing was saved.');
  const keys = loadKeys(ctx);
  keys[name] = { value, targets: [...new Set(users.map((u) => serverTarget(u.value)))] };
  writeJson(keysFile(ctx), keys, 0o600);
  sys.print('Saved on this computer only.');

  const world = look(ctx, config, loadState(ctx), transport);
  const ready = world.plan.filter((s) => s.action === 'pull' && users.some((u) => u.id === s.id));
  const wanted = new Map();
  for (const s of ready) {
    if (s.held) { sys.print(cleanText(s.held)); continue; }
    sys.print(`${cleanText(s.id)}  ${describeServer(world.bundle.items.get(s.id).value)}`);
    if (await yes(sys, flags, 'Add this server now?')) wanted.set(s.id, { here: s.here, there: s.there, action: 'pull' });
    else sys.print('Not added. It will be offered again by  twinsetup sync');
  }
  if (wanted.size) {
    execute(ctx, sys, config, transport, wanted);
    sys.print('Added. Restart Claude to load it.');
  }
  return 0;
}

function doSkip(ctx, sys, id, on) {
  if (!id) throw new Error(`Use:  twinsetup ${on ? 'skip' : 'include'} <id>`);
  const config = loadConfig(ctx);
  const clean = id.replace(/\/+$/, '');
  const skip = new Set(config.skip);
  if (on) skip.add(clean); else skip.delete(clean);
  saveConfig(ctx, { ...config, skip: [...skip].sort() });
  if (on) sys.print(`Skipping ${cleanText(clean)} on this computer.`);
  else if (isSkipped([...skip], clean)) sys.print(`${cleanText(clean)} is still covered by another skip: ${[...skip].join(', ')}`);
  else sys.print(`${cleanText(clean)} is included again.`);
  return 0;
}

async function doRemove(ctx, sys, id, flags) {
  if (!id) throw new Error('Use:  twinsetup remove <id>');
  const config = loadConfig(ctx);
  const transport = transportFor(ctx, config);
  await refusePublic(ctx, sys, config);
  const world = look(ctx, config, loadState(ctx), transport);
  const entry = validId(ctx, id) ? world.bundle.items.get(id) : null;
  if (!entry) throw new Error(`The shared copy has no item called ${cleanText(id)}. See  twinsetup status`);
  if (blockedReason(world.scanned, id) || isSkipped(config.skip, id)) throw new Error(`${cleanText(id)} is not shared from this computer, so remove it from the other one.`);
  sys.print(`${cleanText(id)} will leave the shared copy. The copy on this computer moves to the backup folder.\nThe other computer will ask before moving its copy.`);
  if (!await yes(sys, flags, 'Remove it?')) { sys.print('Nothing was changed. Add --yes to go ahead.'); return 2; }
  const r = execute(ctx, sys, config, transport, new Map([[id, { action: 'tombstone', here: world.here.get(id), there: entry.hash }]]));
  if (r.skipped.length || r.held.length) throw new Error('It could not be removed just now. Try again.');
  sys.print('Removed.');
  return 0;
}

function doUndo(ctx, sys) {
  const dir = listBackups(ctx).reverse().find((d) => !readJournal(d).undone);
  if (!dir) { sys.print('There is nothing to undo.'); return 0; }
  const state = loadState(ctx);
  state.pending = dir;
  saveState(ctx, state);
  const journal = restore(ctx, dir);
  markUndone(dir);
  rewind(state, journal);
  state.pending = null;
  saveState(ctx, state);
  for (const p of [...journal.files, ...journal.json].map((f) => f.path)) sys.print(`  ${p}`);
  sys.print('Put this computer back to how it was before the last change. The shared copy was not changed.');
  if (fs.existsSync(path.join(dir, 'replaced'))) sys.print(`What was there just before the undo is kept in ${path.join(dir, 'replaced')}`);
  return 0;
}

function doAuto(ctx, sys, word) {
  if (word === 'off') { sys.autostartOff(); sys.print('Sign-in sync is off.'); return 0; }
  if (word !== 'on') throw new Error('Use:  twinsetup auto on   or   twinsetup auto off');
  const config = loadConfig(ctx);
  if (!config.link) throw new Error('Link a shared place first:  twinsetup link <folder or git address>');
  saveConfig(ctx, config);
  const r = sys.autostartOn([path.join(ctx.dataDir, 'app', 'cli.mjs'), 'sync', '--auto'], path.join(ctx.dataDir, 'auto.log'));
  if (r && !r.ok) throw new Error(`Could not turn on sign-in sync. ${r.err}`);
  sys.print('Sign-in sync is on. It only copies ordinary text changes.');
  sys.print('New servers, hooks, wider permissions, removals and conflicts wait for you.');
  return 0;
}

function doInstall(ctx, sys) {
  fs.mkdirSync(ctx.dataDir, { recursive: true, mode: 0o700 });
  saveConfig(ctx, loadConfig(ctx));
  sys.print('TwinSetup is installed.');
  sys.print('Open a new terminal window, then use  twinsetup');
}

function doUninstall(ctx, sys, flags) {
  sys.autostartOff();
  // Backups may be the only copy of something that was replaced or removed.
  const precious = listBackups(ctx).some((d) => {
    const j = readJournal(d);
    return !j.undone && (j.files.some((f) => f.existed) || j.json.some((x) => x.keys.some((k) => k.had)));
  });
  if (precious && !flags.has('--delete-backups')) {
    const to = path.join(ctx.home, `twinsetup-backups-${Date.now()}`);
    fs.renameSync(path.join(ctx.dataDir, 'backups'), to);
    sys.print(`Your backups were kept in ${to}\nThey can hold keys from your config files. Delete that folder when you do not need it.`);
  }
  sys.removeFromPath();
  sys.removeHomeDir();
  sys.print('TwinSetup is removed. What it synced stays in place, and the shared copy was not touched.');
  return 0;
}

const COMMANDS = ['install', 'link', 'status', 'sync', 'push', 'pull', 'conflicts', 'resolve', 'key', 'skip', 'include', 'remove', 'undo', 'auto', 'unlink', 'uninstall'];

export async function main(argv, ctx, sys) {
  let release = null;
  try {
    const { command, args, flags, link } = parseArgs(argv);
    if (flags.has('--version') || command === 'version') { sys.print(VERSION); return 0; }
    if (!command || command === 'help' || flags.has('--help')) { sys.print(HELP); return 0; }
    if (!COMMANDS.includes(command)) { sys.print(`Unknown command: ${cleanText(command)}\n`); sys.print(HELP); return 1; }

    release = lock(ctx);
    if (!release) {
      if (flags.has('--auto')) return 0;
      sys.print('TwinSetup is already running. Wait for it to finish, then try again.');
      return 1;
    }
    // A damaged file of our own must never stop someone from removing TwinSetup.
    try { recover(ctx, sys); } catch (e) { if (command !== 'uninstall') throw e; sys.print(e.message); }
    switch (command) {
      case 'install': {
        doInstall(ctx, sys);
        if (link) return await doLink(ctx, sys, link, flags);
        if (!loadConfig(ctx).link) explainChoices(ctx, sys);
        return 0;
      }
      case 'link': return await doLink(ctx, sys, args[0] || link, flags);
      case 'status': return doStatus(ctx, sys, false);
      case 'conflicts': return doStatus(ctx, sys, true);
      case 'sync': return flags.has('--auto') ? await autoSync(ctx, sys) : await doSync(ctx, sys, flags, 'both');
      case 'push': return await doSync(ctx, sys, flags, 'push');
      case 'pull': return await doSync(ctx, sys, flags, 'pull');
      case 'resolve': return await doResolve(ctx, sys, args[0], flags);
      case 'key': return await doKey(ctx, sys, args[0], args.slice(1), flags);
      case 'skip': return doSkip(ctx, sys, args[0], true);
      case 'include': return doSkip(ctx, sys, args[0], false);
      case 'remove': return await doRemove(ctx, sys, args[0], flags);
      case 'undo': return doUndo(ctx, sys);
      case 'auto': return doAuto(ctx, sys, args[0]);
      case 'unlink': {
        sys.autostartOff();
        saveConfig(ctx, { ...loadConfig(ctx), link: null });
        saveState(ctx, { base: {}, undone: {}, pending: null });
        fs.rmSync(path.join(ctx.dataDir, 'bundle-git'), { recursive: true, force: true });
        sys.print('Unlinked. Your files here and the shared copy are unchanged.');
        return 0;
      }
      default: return doUninstall(ctx, sys, flags);
    }
  } catch (e) {
    sys.print(process.env.DEBUG === '1' ? e.stack : e.message);
    if (argv.includes('--auto')) sys.notify('Sign-in sync could not finish. Run: twinsetup status');
    return 1;
  } finally {
    release?.();
  }
}
