// What this computer has (scan), and how to write an item onto it (prepare).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { tokenize, detokenize, collapse, mapStrings } from './paths.mjs';
import { scanBytes, scanText, isText, isSecretName, redactServer, fillPlaceholders, placeholderNames } from './secrets.mjs';
import * as P from './portable.mjs';
import { parseObject } from './jsonedit.mjs';

export const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const MAX_FILE = 5 * 1024 * 1024;
const MAX_FILES = 2000;
const SKIP_DIRS = /^(?:node_modules|\.git|\.?credentials?|\.?secrets|\.ssh|\.aws|__pycache__)$/i;
const SKIP_FILES = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini|\.env(?:\..*)?|\.netrc|\.npmrc|id_(?:rsa|ed25519|ecdsa).*|credentials.*\.json|.*\.(?:pem|key|p12|pfx|pyc|tmp))$/i;
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;
export const safeSegment = (s) => !!s && s !== '.' && s !== '..' && !/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(s)
  && !/[. ]$/.test(s) && !RESERVED.test(s) && s.length <= 200 && !['__proto__', 'constructor', 'prototype'].includes(s);
export const safeRel = (rel) => typeof rel === 'string' && rel.split('/').every(safeSegment) && rel.split('/').length <= 20;
export const skippedRel = (rel) => { const p = rel.split('/'); return p.slice(0, -1).some((s) => SKIP_DIRS.test(s)) || SKIP_FILES.test(p[p.length - 1]); };

// [id prefix, which app folder, folder name, extensions]
const FILE_GROUPS = [['claude/rules/', 'claude', 'rules'], ['claude/agents/', 'claude', 'agents'],
  ['claude/commands/', 'claude', 'commands'], ['claude/output-styles/', 'claude', 'output-styles'],
  ['claude/hooks/', 'claude', 'hooks', /\.(?:[cm]?js|py)$/i], ['codex/prompts/', 'codex', 'prompts']];
const SKILL_GROUPS = [['claude/skills/', 'claude'], ['codex/skills/', 'codex']];
const SINGLE = { 'claude/memory': ['claude', 'CLAUDE.md'], 'codex/agents': ['codex', 'AGENTS.md'] };

// Where an item made of files lives.
export function locate(ctx, id) {
  if (Object.hasOwn(SINGLE, id)) return { base: ctx[`${SINGLE[id][0]}Dir`], file: path.join(ctx[`${SINGLE[id][0]}Dir`], SINGLE[id][1]) };
  for (const [prefix, app, folder, only] of FILE_GROUPS) {
    const rel = id.startsWith(prefix) ? id.slice(prefix.length) : null;
    if (rel && safeRel(rel) && !skippedRel(rel) && !rel.split('/').some((s) => s.startsWith('.')) && (!only || only.test(rel))) {
      const base = path.join(ctx[`${app}Dir`], folder);
      return { base, file: path.join(base, ...rel.split('/')) };
    }
  }
  for (const [prefix, app] of SKILL_GROUPS) {
    const name = id.startsWith(prefix) ? id.slice(prefix.length) : null;
    if (name && safeSegment(name) && !name.startsWith('.') && name !== 'synced' && !SKIP_DIRS.test(name)) {
      const base = path.join(ctx[`${app}Dir`], 'skills');
      return { base, dir: path.join(base, name) };
    }
  }
  return null;
}

export const isJsonId = (id) => /^(?:claude\/settings\/|claude\/env\/|mcp\/(?:code|desktop)\/)./.test(id);
export function validId(ctx, id) {
  if (typeof id !== 'string' || id.length > 400 || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(id)) return false;
  if (id.startsWith('claude/settings/')) return P.SETTINGS_KEYS.includes(id.slice(16));
  if (id.startsWith('claude/env/')) { const n = id.slice(11); return /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && !P.ENV_STAYS.test(n) && !isSecretName(n) && n !== '__proto__'; }
  if (/^mcp\/(?:code|desktop)\//.test(id)) { const n = id.split('/').slice(2).join('/'); return !!n && !['__proto__', 'constructor', 'prototype'].includes(n); }
  return !!locate(ctx, id);
}

// ---- reading ---------------------------------------------------------------
const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
export const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const inside = (root, p) => p === root || p.startsWith(root + path.sep);

// Files under dir. Links are only followed when they stay inside stayIn.
export function walk(dir, stayIn, notes, prefix = '', out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') { out.unreadable = true; notes.push(`Cannot read the folder ${dir} (${e.code})`); }
    return out;
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(dir, e.name);
    const rel = (prefix + e.name).normalize('NFC');
    let st = lstat(abs);
    if (st?.isSymbolicLink()) {
      let real = null;
      try { real = fs.realpathSync(abs); } catch { /* broken link */ }
      st = real && stayIn && inside(stayIn, real) ? fs.statSync(real) : null;
      if (!st || st.isDirectory()) { notes.push(`Not copied, it is a link: ${abs}`); continue; }
    }
    if (st?.isDirectory()) { if (!SKIP_DIRS.test(e.name)) walk(abs, stayIn, notes, `${rel}/`, out); }
    else if (st?.isFile() && !SKIP_FILES.test(e.name)) out.push({ rel, abs, size: st.size, mode: st.mode });
    if (out.length > MAX_FILES) return out;
  }
  return out;
}

const textToShared = (data, ctx) => (isText(data) ? Buffer.from(tokenize(data.toString('utf8').replace(/\r\n/g, '\n'), ctx)) : data);

function readFileEntry(ctx, abs, rel, id, state) {
  let st, data;
  try {
    st = fs.statSync(abs);
    if (st.size > MAX_FILE) { state.blocked.set(id, `${rel} is over 5 MB`); return null; }
    data = fs.readFileSync(abs);
  } catch (e) { state.blocked.set(id, `cannot be read (${e.code}): ${abs}`); return null; }
  const found = scanBytes(data);
  if (found.length) {
    for (const f of found) if (f.value.length >= 8 && !f.value.startsWith('-----')) state.secrets.add(f.value);
    state.blocked.set(id, `looks like it holds a key: ${abs}${found[0].line ? ` line ${found[0].line}` : ''}`);
    return null;
  }
  return { data: textToShared(data, ctx), exec: ctx.platform !== 'win32' && !!(st.mode & 0o111) };
}

export function itemHash(item) {
  if (item.type === 'json') return sha(collapse(P.stable(item.value)));
  return sha([...item.files.keys()].sort().map((rel) => {
    const { data } = item.files.get(rel);
    return `${JSON.stringify(rel)}:${sha(isText(data) ? collapse(data.toString('utf8')) : data)}`;
  }).join('\n'));
}

export function desktopConfigs(ctx) {
  const name = 'claude_desktop_config.json';
  let dirs;
  if (ctx.platform === 'darwin') dirs = [path.join(ctx.home, 'Library', 'Application Support', 'Claude')];
  else if (ctx.platform !== 'win32') dirs = [path.join(ctx.home, '.config', 'Claude')];
  else {
    const local = ctx.env.LOCALAPPDATA || path.join(ctx.home, 'AppData', 'Local');
    let packages = [];
    try { packages = fs.readdirSync(path.join(local, 'Packages')).filter((n) => /^Claude_/i.test(n)); } catch { /* none */ }
    // The Store version reads its own private folder, so that one comes first.
    dirs = [...packages.map((p) => path.join(local, 'Packages', p, 'LocalCache', 'Roaming', 'Claude')),
      path.join(ctx.env.APPDATA || path.join(ctx.home, 'AppData', 'Roaming'), 'Claude')];
  }
  return dirs.filter((d) => fs.existsSync(d)).map((d) => path.join(d, name));
}

// The Claude folder as it appears in the shared copy. (Tests imitate another computer's home.)
export const claudeShared = (ctx) => tokenize(ctx.claudeDir === ctx.home || ctx.claudeDir.startsWith(ctx.home + path.sep)
  ? ctx.homeText + ctx.claudeDir.slice(ctx.home.length) : ctx.claudeDir, ctx, { config: true }).replace(/\\/g, '/');
const stays = (ctx) => (ctx.platform === 'win32' ? 'stays on this Windows PC' : 'stays on this Mac');

export function scan(ctx) {
  const state = { items: new Map(), blocked: new Map(), blockedPrefix: new Map(), notes: [], secrets: new Set(), local: { code: {}, desktop: {} } };
  const addFiles = (id, files) => { if (files.size) state.items.set(id, { id, type: 'files', files }); };

  for (const [id, [app, name]] of Object.entries(SINGLE)) {
    const abs = path.join(ctx[`${app}Dir`], name);
    if (!fs.existsSync(abs)) continue;
    const entry = readFileEntry(ctx, abs, name, id, state);
    if (entry) addFiles(id, new Map([[name, entry]]));
  }
  for (const [prefix, app, folder, only] of FILE_GROUPS) {
    const root = path.join(ctx[`${app}Dir`], folder);
    for (const f of walk(root, null, state.notes)) {
      if (only && !only.test(f.rel)) continue;
      const id = prefix + f.rel;
      if (f.rel.split('/').some((s) => s.startsWith('.'))) continue;
      if (!safeRel(f.rel)) { state.blocked.set(id, 'has a name the other system cannot use'); continue; }
      const entry = readFileEntry(ctx, f.abs, f.rel, id, state);
      if (entry) addFiles(id, new Map([[f.rel.split('/').pop(), entry]]));
    }
  }
  for (const [prefix, app] of SKILL_GROUPS) {
    const root = path.join(ctx[`${app}Dir`], 'skills');
    let names = [];
    try { names = fs.readdirSync(root); } catch { /* none */ }
    for (const raw of names) {
      const name = raw.normalize('NFC');
      const id = prefix + name;
      const dir = path.join(root, raw);
      if (name.startsWith('.') || name === 'synced' || SKIP_DIRS.test(name)) continue;
      const st = lstat(dir);
      if (st?.isSymbolicLink()) { state.blocked.set(id, 'is a link to another folder'); continue; }
      if (!st?.isDirectory()) continue;
      if (!safeSegment(name)) { state.blocked.set(id, 'has a name the other system cannot use'); continue; }
      const found = walk(dir, fs.realpathSync(dir), state.notes);
      if (found.unreadable) { state.blocked.set(id, 'has a folder that cannot be read'); continue; }
      if (found.length > MAX_FILES) { state.blocked.set(id, `has more than ${MAX_FILES} files`); continue; }
      const files = new Map();
      for (const f of found) {
        if (!safeRel(f.rel)) { state.blocked.set(id, `has a file name the other system cannot use: ${f.rel}`); break; }
        const entry = readFileEntry(ctx, f.abs, f.rel, id, state);
        if (!entry) break;
        files.set(f.rel, entry);
      }
      if (!state.blocked.has(id)) addFiles(id, files);
    }
  }

  const addJson = (id, value) => state.items.set(id, { id, type: 'json', value });
  const readConfig = (file, prefixes) => {
    try { return parseObject(readText(file), file); } catch (e) {
      for (const p of prefixes) state.blockedPrefix.set(p, e.message);
      state.notes.push(e.message);
      return null;
    }
  };

  const settings = readConfig(ctx.settingsFile, ['claude/settings/', 'claude/env/']);
  for (const [key, value] of Object.entries(settings || {})) {
    if (key === 'env' && value && typeof value === 'object') {
      for (const [name, v] of Object.entries(value)) {
        const id = `claude/env/${name}`;
        const secret = isSecretName(name) || scanText(`${name}=${v}`).length || redactServer('env', { env: { [name]: String(v) } }).secrets.size;
        if (secret) { if (typeof v === 'string' && v.length >= 8) state.secrets.add(v); state.blocked.set(id, `${stays(ctx)}: it looks like a key`); }
        else if (P.ENV_STAYS.test(name) || typeof v !== 'string' || !validId(ctx, id)) state.blocked.set(id, stays(ctx));
        else addJson(id, tokenize(v, ctx, { config: true }));
      }
    } else if (P.SETTINGS_KEYS.includes(key)) {
      const id = `claude/settings/${key}`;
      const shared = P.settingToShared(key, value, ctx, claudeShared(ctx));
      if (shared === null) state.blocked.set(id, `${stays(ctx)}: its command only works here`);
      else if (scanText(JSON.stringify(shared, null, 1)).length) state.blocked.set(id, `${stays(ctx)}: it looks like it holds a key`);
      else {
        try { P.checkJson(shared); addJson(id, shared); } catch (e) { state.blocked.set(id, `cannot be carried: it ${e.message}`); }
      }
    }
  }

  const servers = (where, file, config) => {
    for (const [name, server] of Object.entries(config?.mcpServers || {})) {
      const id = `mcp/${where}/${name}`;
      if (!server || typeof server !== 'object' || !validId(ctx, id)) continue;
      state.local[where][name] = server;
      const { value, secrets } = redactServer(name, P.serverToShared(server, ctx));
      for (const v of secrets.values()) if (v.length >= 8) state.secrets.add(v);
      try { P.checkItemValue(id, value, ctx, claudeShared(ctx)); addJson(id, value); }
      catch (e) { state.blocked.set(id, `cannot be carried: it ${e.message}`); }
    }
  };
  servers('code', ctx.claudeJson, readConfig(ctx.claudeJson, ['mcp/code/']));
  const desktop = desktopConfigs(ctx);
  if (!desktop.length) state.blockedPrefix.set('mcp/desktop/', 'Claude desktop is not set up on this computer');
  else {
    const file = desktop.find((f) => fs.existsSync(f)) || desktop[0];
    servers('desktop', file, readConfig(file, ['mcp/desktop/']));
  }
  return state;
}

export function blockedReason(scanned, id) {
  if (scanned.blocked.has(id)) return scanned.blocked.get(id);
  for (const [p, why] of scanned.blockedPrefix) if (id.startsWith(p)) return why;
  return null;
}

// ---- writing ---------------------------------------------------------------
function linkInTheWay(base, target) {
  for (let p = target; p !== base && inside(base, p); p = path.dirname(p)) if (lstat(p)?.isSymbolicLink()) return p;
  return null;
}

function fileBytes(ctx, data, target) {
  if (!isText(data)) return data;
  let text = detokenize(data.toString('utf8'), ctx);
  const old = lstat(target) ? fs.readFileSync(target) : null;
  const ext = path.extname(target).toLowerCase();
  const crlf = ext !== '.sh' && (['.ps1', '.cmd', '.bat'].includes(ext) || !!old?.includes('\r\n'));
  if (crlf) text = text.replace(/\n/g, '\r\n');
  return Buffer.from(text);
}

// Turn one item (or its removal, item = null) into file and JSON changes.
// Returns { ops } or { held: reason }. deps: { which, exists, keys }.
export function prepare(ctx, scanned, id, item, deps) {
  if (!isJsonId(id)) {
    const where = locate(ctx, id);
    const local = scanned.items.get(id);
    const clash = [...scanned.items.keys()].find((k) => k !== id && k.toLowerCase() === id.toLowerCase());
    if (clash) return { held: `a different item here differs only in capital letters: ${clash}` };
    const ops = [];
    if (where.file) {
      const link = linkInTheWay(where.base, path.dirname(where.file));
      if (link) return { held: `${link} is a link, so nothing is written through it` };
      if (lstat(where.file)?.isDirectory()) return { held: `${where.file} is a folder here` };
      if (!item && lstat(where.file)?.isSymbolicLink()) return { held: `${where.file} is a link, so it is not removed` };
      if (!item) { if (local) ops.push({ type: 'file', path: where.file, data: null }); return { ops }; }
      const entry = [...item.files.values()][0];
      ops.push({ type: 'file', path: where.file, data: fileBytes(ctx, entry.data, where.file), exec: entry.exec });
      return { ops };
    }
    if (lstat(where.dir)?.isSymbolicLink()) return { held: `${where.dir} is a link, so nothing is written through it` };
    for (const [rel, entry] of item ? item.files : []) {
      const target = path.join(where.dir, ...rel.split('/'));
      if (linkInTheWay(where.base, target)) return { held: `${target} is a link, so nothing is written through it` };
      if (lstat(target)?.isDirectory()) return { held: `${target} is a folder here` };
      ops.push({ type: 'file', path: target, data: fileBytes(ctx, entry.data, target), exec: entry.exec || entry.data.subarray(0, 2).toString() === '#!', stop: where.base });
    }
    if (local) {
      for (const f of walk(where.dir, null, [])) {
        if (local.files.has(f.rel) && !item?.files.has(f.rel)) ops.push({ type: 'file', path: f.abs, data: null, stop: where.base });
      }
    }
    return { ops };
  }

  if (id.startsWith('claude/env/')) {
    const value = item ? detokenize(item.value, ctx, { config: true }) : undefined;
    return { ops: [{ type: 'json', path: ctx.settingsFile, key: 'env', name: id.slice(11), value }] };
  }
  if (id.startsWith('claude/settings/')) {
    const key = id.slice(16);
    return { ops: [{ type: 'json', path: ctx.settingsFile, key, value: item ? P.settingToLocal(key, item.value, ctx) : undefined }] };
  }
  const [, where, ...rest] = id.split('/');
  const name = rest.join('/');
  // Never start a new desktop file next to an existing one: it could hide the servers in the old one.
  const desktop = where === 'desktop' ? desktopConfigs(ctx) : [];
  const present = desktop.filter((f) => fs.existsSync(f));
  const files = where === 'code' ? [ctx.claudeJson] : present.length ? present : desktop.slice(0, 1);
  if (!files.length) return { held: 'Claude desktop is not set up on this computer' };
  let value;
  if (item) {
    const existing = scanned.local[where][name];
    const local = P.serverToLocal(item.value, ctx, existing, deps);
    if (local.held) return local;
    const values = new Map();
    const target = serverTarget(item.value);
    // A key is only reused for the same program or web address it was given to.
    for (const n of placeholderNames(item.value)) {
      const saved = deps.keys[n];
      if (saved && saved.targets?.includes(target)) values.set(n, saved.value);
    }
    if (existing) {
      const mine = redactServer(name, P.serverToShared(existing, ctx));
      if (serverTarget(mine.value) === target) for (const [n, v] of mine.secrets) values.set(n, detokenize(v, ctx, { config: true }));
    }
    const missing = placeholderNames(item.value).filter((n) => !values.has(n));
    if (missing.length) return { held: `needs a key: run  twinsetup key ${missing[0]}`, needs: missing };
    value = mapStrings(local.server, (s) => fillPlaceholders(s, values));
  }
  return { ops: files.map((f) => ({ type: 'json', path: f, key: 'mcpServers', name, value })) };
}

// What a key was given to: the web host, or the program and the package or script it runs.
export function serverTarget(shared) {
  if (shared.url) return String(shared.url).replace(/^([a-z]+:\/\/)(?:[^/]*@)?([^/?#]*).*$/i, '$1$2');
  const what = (shared.args || []).find((a) => !String(a).startsWith('-') && !String(a).includes('{{TWINSETUP:KEY:')) || '';
  return `${shared.command} ${String(what).replace(/(?!^)@[\w.\-^~]+$/, '')}`;
}
