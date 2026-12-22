// Turning settings, hooks and MCP entries into a form both systems understand,
// and checking whatever arrives from the shared copy. Pure functions.
import { tokenize, detokenize, mapStrings } from './paths.mjs';
import { scanText, placeholderNames, keySlug } from './secrets.mjs';

export const SETTINGS_KEYS = ['model', 'permissions', 'enabledPlugins', 'extraKnownMarketplaces', 'outputStyle', 'language',
  'includeCoAuthoredBy', 'includeGitInstructions', 'attribution', 'alwaysThinkingEnabled', 'effortLevel',
  'cleanupPeriodDays', 'showTurnDuration', 'spinnerTipsEnabled', 'theme', 'hooks', 'statusLine'];

export const ENV_STAYS = /^(?:ANTHROPIC_(?:.*URL|.*HEADERS|.*KEY|.*TOKEN)|CLAUDE_CODE_(?:USE_.*|.*HELPER.*|SHELL.*)|.*_PROXY|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|NODE_TLS.*|SSL_CERT.*|LD_.*|DYLD_.*|PATH|HOME|SHELL|BASH_ENV|ENV|PYTHON.*|GIT_.*|OTEL_.*|CLAUDE_CONFIG_DIR|CODEX_HOME|USERPROFILE|APPDATA|LOCALAPPDATA|COMSPEC|AWS_.*|GOOGLE_.*|AZURE_.*|CLOUD_ML.*|VERTEX.*)$/i;

const BAD_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const cleanText = (s) => String(s)
  .replace(/\{\{TWINSETUP:HOME(?:_[A-Z]+)?\}\}/g, '~').replace(/\{\{TWINSETUP:KEY:([^{}]*)\}\}/g, '<key $1>')
  .replace(new RegExp(BAD_CHARS.source, 'g'), '?').replace(/[\r\n\t]+/g, ' ');

export function checkJson(value, depth = 0) {
  if (depth > 12) throw new Error('nested too deeply');
  if (typeof value === 'string') { if (BAD_CHARS.test(value)) throw new Error('has hidden control characters'); return; }
  if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) {
      if (BAD_KEYS.has(k) || BAD_CHARS.test(k)) throw new Error(`has a forbidden name "${cleanText(k)}"`);
      checkJson(value[k], depth + 1);
    }
  }
}

export function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

// ---- MCP servers -----------------------------------------------------------
const SHIMS = new Set(['npx', 'npm', 'pnpm', 'pnpx', 'yarn', 'uvx']);
export const bareName = (cmd) => String(cmd).split(/[\\/]/).pop().replace(/\.(?:exe|cmd|bat)$/i, '');
export const isAbsolute = (p) => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(p);

export function unwrapCmd(server) {
  const { command, args = [] } = server;
  if (typeof command !== 'string' || bareName(command).toLowerCase() !== 'cmd' || !Array.isArray(args)) return server;
  if (String(args[0]).toLowerCase() !== '/c' || args.length < 2) return server;
  let rest = args.slice(1);
  if (rest.length === 1 && !/["'^&|<>]/.test(rest[0])) rest = String(rest[0]).split(/\s+/).filter(Boolean);
  const name = bareName(rest[0]).toLowerCase();
  return SHIMS.has(name) ? { ...server, command: name, args: rest.slice(1) } : server;
}

// Local entry -> shared form (before keys are taken out).
export function serverToShared(server, ctx) {
  let s = { ...unwrapCmd(server) };
  s = mapStrings(s, (v) => tokenize(v, ctx, { config: true }));
  // "no arguments" and an empty list are the same thing.
  if (Array.isArray(s.args) && !s.args.length) delete s.args;
  if (typeof s.command === 'string') {
    if (isAbsolute(s.command)) s.command = bareName(s.command);
    if (SHIMS.has(bareName(s.command).toLowerCase()) && !/[\\/]/.test(s.command)) s.command = bareName(s.command).toLowerCase();
    else if (/^[^\\/]+\.exe$/i.test(s.command)) s.command = s.command.slice(0, -4);
  }
  return s;
}

// Shared form -> this computer. Returns { server } or { held: reason }.
export function serverToLocal(shared, ctx, existing, { which, exists }) {
  const s = mapStrings(shared, (v) => detokenize(v, ctx, { config: true }));
  if (typeof s.command !== 'string') return { server: s };
  const old = existing && typeof existing.command === 'string' ? unwrapCmd(existing).command : null;
  const fromHome = shared.command.startsWith('{{TWINSETUP:HOME');
  const keepOld = old && isAbsolute(old) && bareName(old).toLowerCase() === bareName(s.command).toLowerCase() && exists(old);
  if (fromHome) {
    if (!exists(s.command)) return { held: `not on this machine: there is no program at ${cleanText(s.command)}` };
  } else if (keepOld) s.command = old;
  else if (!which(s.command)) return { held: `not on this machine: the program "${cleanText(s.command)}" was not found` };
  if (ctx.platform === 'win32' && SHIMS.has(shared.command)) {
    return { server: { ...s, command: 'cmd', args: ['/c', shared.command, ...(s.args || [])] } };
  }
  return { server: s };
}

export const describeServer = (s) => cleanText(s.command
  ? `runs: ${[s.command, ...(s.args || [])].join(' ')}${s.env && Object.keys(s.env).length ? `   with ${Object.entries(s.env).map(([k, v]) => `${k}=${v}`).join(' ')}` : ''}`
  : `connects to: ${s.url}${s.headers ? `   with headers ${Object.entries(s.headers).map(([k, v]) => `${k}: ${v}`).join(', ')}` : ''}`);

// ---- hooks and status line -------------------------------------------------
export function splitCommand(command) {
  const words = [];
  let cur = '', quote = '', has = false;
  for (const c of command) {
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && (c === '$' || c === '`')) return null;
      else cur += c;
    } else if (c === '"' || c === "'") { quote = c; has = true; }
    else if (c === ' ' || c === '\t') { if (has || cur) words.push(cur); cur = ''; has = false; }
    else if (/[;&|<>`$()\n\r]/.test(c)) return null;
    else cur += c;
  }
  if (quote) return null;
  if (has || cur) words.push(cur);
  return words;
}

const joinCommand = (words) => words.map((w) => (/^[A-Za-z0-9_\-./@:=,+~]+$/.test(w) ? w : `"${w}"`)).join(' ');

// A command is portable when it is node, npx or python, and every file it names
// is one that TwinSetup carries. claudeShared is the Claude folder in shared form.
export function commandToShared(command, ctx, claudeShared) {
  if (typeof command !== 'string') return null;
  const words = splitCommand(tokenize(command, ctx, { config: false }));
  if (!words || !words.length) return null;
  if (!/^(?:node|npx|python3?)(?:\.exe|\.cmd)?$/i.test(words[0])) return null;
  let program = words[0].toLowerCase().replace(/\.(?:exe|cmd)$/, '');
  if (program === 'python') program = 'python3';
  const out = [program];
  for (const raw of words.slice(1)) {
    let w = raw;
    if (/^(?:-e|-c|-p|--eval|--print|--call)(?:=|$)/.test(w)) return null;
    if (/["%]/.test(w)) return null;
    if (/^\{\{TWINSETUP:HOME|^~[\\/]/.test(w)) {
      w = w.replace(/\\/g, '/').replace(/^~/, '{{TWINSETUP:HOME}}').replace(/\{\{TWINSETUP:HOME_[A-Z]+\}\}/, '{{TWINSETUP:HOME}}');
      const inside = w.startsWith(`${claudeShared}/`) ? w.slice(claudeShared.length + 1) : null;
      if (!inside || !/^(?:skills|hooks)\//.test(inside) || inside.split('/').includes('..')) return null;
    } else if (/[\\/]/.test(w) && !(program === 'npx' && /^@[\w\-.]+\/[\w\-.]+(?:@[\w\-.]+)?$/.test(w))) return null;
    else if (program !== 'npx' && /\.(?:[cm]?js|py)$/i.test(w)) return null;
    out.push(w);
  }
  return joinCommand(out);
}

export function commandToLocal(command, ctx) {
  const words = splitCommand(command).map((w) => detokenize(w, ctx, { forward: true }));
  if (ctx.platform === 'win32' && words[0] === 'python3') words[0] = 'python';
  return joinCommand(words);
}

const HOOK_FIELDS = new Set(['type', 'command', 'prompt', 'timeout', 'model', 'statusMessage', 'async']);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function mapHooks(hooks, fn) {
  if (!isObject(hooks)) return null;
  const out = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) return null;
    out[event] = [];
    for (const g of groups) {
      if (!isObject(g) || !Array.isArray(g.hooks) || Object.keys(g).some((k) => k !== 'matcher' && k !== 'hooks')) return null;
      const list = [];
      for (const h of g.hooks) {
        if (!isObject(h) || Object.keys(h).some((k) => !HOOK_FIELDS.has(k))) return null;
        if (h.type === 'command') {
          const command = fn(h.command);
          if (command === null) return null;
          list.push({ ...h, command });
        } else if (h.type === 'prompt' || h.type === 'agent') list.push({ ...h });
        else return null;
      }
      out[event].push({ ...g, hooks: list });
    }
  }
  return out;
}

export function settingToShared(key, value, ctx, claudeShared) {
  if (key === 'hooks') return mapHooks(value, (c) => commandToShared(c, ctx, claudeShared));
  if (key === 'statusLine') {
    if (!isObject(value) || value.type !== 'command') return null;
    const command = commandToShared(value.command, ctx, claudeShared);
    return command === null ? null : { ...value, command };
  }
  return mapStrings(value, (v) => tokenize(v, ctx, { config: true }));
}

export function settingToLocal(key, shared, ctx) {
  if (key === 'hooks') return mapHooks(shared, (c) => commandToLocal(c, ctx));
  if (key === 'statusLine') return { ...shared, command: commandToLocal(shared.command, ctx) };
  return mapStrings(shared, (v) => detokenize(v, ctx, { config: true }));
}

export const hookCommands = (hooks) => Object.entries(hooks || {}).flatMap(([event, groups]) =>
  groups.flatMap((g) => g.hooks.map((h) => cleanText(`${event}${g.matcher ? ` (${g.matcher})` : ''}: ${h.command ?? `prompt "${h.prompt}"`}`))));

// ---- What makes a change need a person to look ------------------------------
const LOOSE_MODES = ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];
export function widening(before = {}, after = {}) {
  const list = (o, k) => (Array.isArray(o?.[k]) ? o[k] : []);
  const out = [];
  for (const k of ['allow', 'additionalDirectories']) {
    for (const r of list(after, k)) if (!list(before, k).includes(r)) out.push(`new ${k === 'allow' ? 'allowed action' : 'extra folder'}: ${r}`);
  }
  for (const k of ['deny', 'ask']) {
    for (const r of list(before, k)) if (!list(after, k).includes(r)) out.push(`removes a "${k}" rule: ${r}`);
  }
  const mode = after?.defaultMode;
  if (mode && mode !== before?.defaultMode && mode !== 'default' && mode !== 'plan') {
    out.push(`permission mode becomes ${mode}${LOOSE_MODES.indexOf(mode) >= 4 ? ' (runs things without asking)' : ''}`);
  }
  for (const k of Object.keys(after || {})) {
    if (!['allow', 'deny', 'ask', 'additionalDirectories', 'defaultMode'].includes(k) && stable(after[k]) !== stable(before?.[k])) out.push(`changes ${k} to ${stable(after[k])}`);
  }
  return out.map(cleanText);
}

// Lines in a skill, agent or command that grant tools or run programs.
export function frontmatterPowers(text) {
  const inline = String(text).match(/!`[^`\n]+`/g) || [];
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  let on = false;
  return (m ? m[1].split(/\r?\n/) : []).filter((line) => {
    if (/^\S/.test(line)) on = /^["']?(?:allowed-tools|tools|hooks|permissionMode|mcpServers)["']?\s*:/.test(line);
    return on;
  }).concat(inline).join('\n');
}

// ---- Checking what arrives from the shared copy ------------------------------
const stringMap = (v) => isObject(v) && Object.values(v).every((x) => typeof x === 'string');
const stringList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

export function checkItemValue(id, value, ctx, claudeShared) {
  checkJson(value);
  const bad = (why) => { throw new Error(why); };
  if (id.startsWith('mcp/')) {
    const name = id.split('/').slice(2).join('/');
    if (!isObject(value)) bad('is not a server entry');
    if (typeof value.command !== 'string' && typeof value.url !== 'string') bad('has no command or address');
    // Programs outside the home folder always travel as a bare name.
    if (typeof value.command === 'string' && isAbsolute(value.command)) bad('names a program by a full path');
    if (value.args !== undefined && !stringList(value.args)) bad('has arguments that are not text');
    for (const k of ['env', 'headers']) if (value[k] !== undefined && !stringMap(value[k])) bad(`has a broken ${k}`);
    // A server may only ask for its own keys, never another server's.
    for (const n of placeholderNames(value)) if (!n.startsWith(`${keySlug(name)}.`)) bad('asks for another server\'s key');
    return;
  }
  if (id.startsWith('claude/env/')) { if (typeof value !== 'string') bad('is not text'); return; }
  const key = id.slice('claude/settings/'.length);
  if (key === 'permissions') {
    if (!isObject(value)) bad('is not a permissions block');
    for (const k of ['allow', 'deny', 'ask', 'additionalDirectories']) if (value[k] !== undefined && !stringList(value[k])) bad(`has a broken ${k} list`);
  }
  if (key === 'hooks' || key === 'statusLine') {
    // Only commands that TwinSetup itself would have carried are accepted.
    const again = settingToShared(key, mapStrings(value, (v) => v), { ...ctx, homeText: '/nonexistent-home', platform: 'linux' }, claudeShared);
    if (again === null || stable(again) !== stable(value)) bad('has a command that cannot be carried between computers');
  }
  if (scanText(JSON.stringify(value, null, 1)).length) bad('contains what looks like a key');
}
