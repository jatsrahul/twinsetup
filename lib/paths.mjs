// Home folder paths <-> a token, so the shared copy works on both systems. Pure functions.
export const HOME_TOKEN = '{{TWINSETUP:HOME}}';
const TOKEN_RE = /\{\{TWINSETUP:HOME(?:_(FWD|ESC|MSYS|ENV))?\}\}/g;
const token = (form) => (form ? `{{TWINSETUP:HOME_${form}}}` : HOME_TOKEN);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The ways one home folder gets written. Longest first so nothing is half matched.
export function homeForms(home, platform) {
  const h = home.replace(/[\\/]+$/, '');
  if (platform !== 'win32') return [{ form: '', text: h }];
  const back = h.replace(/\//g, '\\');
  const fwd = h.replace(/\\/g, '/');
  const forms = [{ form: 'ESC', text: back.replace(/\\/g, '\\\\') }, { form: '', text: back }, { form: 'FWD', text: fwd }];
  const drive = /^([A-Za-z]):\/(.*)$/.exec(fwd);
  if (drive) forms.push({ form: 'MSYS', text: `/${drive[1].toLowerCase()}/${drive[2]}` });
  return forms;
}

// config = true for values in settings and MCP entries: the rest of the path gets
// "/" in the shared copy, and %USERPROFILE% counts as the home folder.
export function tokenize(text, ctx, { config = false } = {}) {
  const win = ctx.platform === 'win32';
  let out = String(text);
  const forms = homeForms(ctx.homeText, ctx.platform);
  if (win && config) forms.unshift({ form: 'ENV', text: '%USERPROFILE%' });
  for (const { form, text: needle } of forms) {
    // Not part of a longer name: /Users/sam must not match /Users/sam2 or /mnt/Users/sam.
    const re = new RegExp(
      `(?<![\\p{L}\\p{N}_.\\-]|(?<!file:/)/(?=/))${escapeRe(needle)}(?![\\p{L}\\p{N}_\\-]|\\.[\\p{L}\\p{N}_])`,
      win ? 'giu' : 'gu');
    out = out.replace(re, (match, offset, whole) => {
      const before = whole.slice(0, offset);
      if (/[\p{L}\p{N}_\-]$/u.test(before)) return match;
      return token(form);
    });
  }
  if (config && win) {
    out = out.replace(/(\{\{TWINSETUP:HOME(?:_(?:ENV|FWD))?\}\})([^"';,]*)/g, (m, t, tail) => t + tail.replace(/\\+/g, '/'));
  }
  return out;
}

export function detokenize(text, ctx, { config = false, forward = false } = {}) {
  const win = ctx.platform === 'win32';
  const forms = Object.fromEntries(homeForms(ctx.homeText, ctx.platform).map((f) => [f.form, f.text]));
  let out = String(text);
  if (config && win && !forward) {
    out = out.replace(/(\{\{TWINSETUP:HOME(?:_ENV)?\}\})([^"';,]*)/g, (m, t, tail) => t + tail.replace(/\//g, '\\'));
  }
  return out.replace(TOKEN_RE, (m, form = '') => {
    if (!win) return forms[''];
    if (forward) return forms.FWD;
    if (form === 'ENV') return '%USERPROFILE%';
    return forms[form] ?? forms[''];
  });
}

// For comparing: every spelling of "home" is the same thing.
export const collapse = (text) => text.replace(TOKEN_RE, HOME_TOKEN);

export function mapStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
  return value;
}
