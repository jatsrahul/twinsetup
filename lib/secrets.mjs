// Finding keys and passwords, so they never leave the computer. Pure functions.
const PATTERNS = [
  /(?<![A-Za-z0-9])sk-(?=[A-Za-z0-9_\-]*\d)[A-Za-z0-9_\-]{16,}/g,
  /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /glpat-[A-Za-z0-9_\-]{16,}/g,
  /xox[abposr]-[A-Za-z0-9\-]{10,}/g,
  /xapp-[A-Za-z0-9\-]{10,}/g,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/g,
  /AIza[0-9A-Za-z_\-]{30,}/g,
  /ya29\.[0-9A-Za-z_\-]{20,}/g,
  /(?<![A-Za-z0-9_])(?:npm|hf)_[A-Za-z0-9]{30,}/g,
  /shp(?:at|ss)_[a-fA-F0-9]{24,}/g,
  /eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
  /(?<=\bBearer\s+)(?=[A-Za-z0-9._\-+/=]*\d)[A-Za-z0-9._\-+/=]{16,}/g,
  /(?<=AccountKey=)[A-Za-z0-9+/=]{20,}/g,
];

const PLACEHOLDER_WORDS = /^(?:x+|\*+|\.+|changeme|password|secret|token|none|null|true|false|redacted|example.*|your[_\-].*|my[_\-].*|<.*>)$/i;
export const isReference = (v) => /^\$\{[^}]+\}$|^\$[A-Za-z_][A-Za-z0-9_]*$|^%[A-Za-z_][A-Za-z0-9_]*%$|^\{\{.*\}\}$|^<.*>$/.test(v);

export function isSecretName(name) {
  const n = String(name).replace(/^-+/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  if (/(?:max|min|num|count)[_\-]?.*tokens?|tokens$|tokenizer|keyboard|keybind|token[_\-]?(?:limit|budget)/.test(n)) return false;
  return /api[_\-]?key|token|secret|passw|passphrase|(?:^|[_\-])pwd|(?:^|[_\-])pat$|auth(?!or(?:s)?$)|credential|cookie|private[_\-]?key|access[_\-]?key|session[_\-]?(?:id|key)|bearer|(?:^|[_\-])dsn$|connection[_\-]?string|(?:^|[_\-])key$|(?:^|[_\-])sig(?:nature)?$/.test(n);
}

function entropy(s) {
  const counts = new Map();
  for (const c of s) counts.set(c, (counts.get(c) || 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

export function looksRandom(s) {
  if (s.length < 24 || !/^[A-Za-z0-9_\-+=.]+$/.test(s)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return false;
  if (!/\d/.test(s) || !/[A-Za-z]/.test(s)) return false;
  if (/^[0-9a-f]{32,}$/i.test(s)) return true;
  return /[a-z]/.test(s) && /[A-Z]/.test(s) && entropy(s) >= 3.9;
}

// Scan free text (a skill, CLAUDE.md, a script). Returns [{line, value}].
export function scanText(text) {
  const found = [];
  const lines = String(text).split('\n');
  lines.forEach((line, i) => {
    const add = (value) => found.push({ line: i + 1, value });
    for (const re of PATTERNS) for (const m of line.matchAll(re)) add(m[0]);
    for (const m of line.matchAll(/[a-z][a-z0-9+.\-]*:\/\/[^\s/:@"'`]+:([^\s/@"'`]{3,})@/gi)) {
      if (!PLACEHOLDER_WORDS.test(m[1]) && !isReference(m[1])) add(m[1]);
    }
    for (const m of line.matchAll(/\b([A-Za-z0-9_\-]*(?:api[_\-]?key|token|secret|passw(?:or)?d)[A-Za-z0-9_\-]*)["']?\s*[:=]\s*["']?([A-Za-z0-9_\-+/=.!@#%^&*]{8,})/gi)) {
      const v = m[2].replace(/[.,]+$/, '');
      const code = /^[A-Za-z_]+(?:\.[A-Za-z_]+)+$|^[a-z]+[A-Z][A-Za-z]*$/.test(v); // process.env.X, someVariable
      if (isSecretName(m[1]) && /\d/.test(v) && /[A-Za-z]/.test(v) && !code && !PLACEHOLDER_WORDS.test(v) && !isReference(v)) add(v);
    }
    for (const m of line.matchAll(/[A-Za-z0-9_\-+=]{32,}/g)) {
      const before = line.slice(0, m.index);
      if (/sha\d{1,3}[-:]$/i.test(before) || /^[0-9a-f]+$/i.test(m[0])) continue; // checksums and commit ids
      if (looksRandom(m[0]) && entropy(m[0]) >= 4.3 && m[0].replace(/\D/g, '').length >= 3) add(m[0]);
    }
  });
  return found;
}

// Any file, text or not. UTF-16 (common from Windows tools) is read too.
export function scanBytes(data) {
  if (data.length > 1 && data[0] === 0xff && data[1] === 0xfe) return scanText(data.toString('utf16le'));
  if (isText(data)) return scanText(data.toString('utf8'));
  const found = [];
  for (const s of [data.toString('latin1'), data.toString('utf16le')]) {
    for (const re of PATTERNS) for (const m of s.matchAll(re)) found.push({ line: 0, value: m[0] });
  }
  return found;
}

export function isText(data) {
  if (data.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(data); return true; } catch { return false; }
}

const PH = /\{\{TWINSETUP:KEY:([^{}]+)\}\}/g;
export const placeholder = (name) => `{{TWINSETUP:KEY:${name}}}`;
export const placeholderNames = (value) => [...JSON.stringify(value).matchAll(PH)].map((m) => JSON.parse(`"${m[1]}"`));
export const fillPlaceholders = (s, values) => s.replace(PH, (m, name) => (values.has(name) ? values.get(name) : m));
export const keySlug = (s) => String(s).replace(/[^\p{L}\p{N}_\-]+/gu, '_');

// Take the keys out of one MCP server entry. Returns { value, secrets: Map name -> value }.
export function redactServer(serverName, server) {
  const secrets = new Map();
  const slug = keySlug(serverName);
  const hide = (label, raw) => {
    if (!raw || isReference(raw)) return raw;
    const base = `${slug}.${keySlug(String(label).replace(/^-+/, ''))}`;
    let name = base;
    for (let i = 2; secrets.has(name) && secrets.get(name) !== raw; i++) name = `${base}_${i}`;
    secrets.set(name, raw);
    return placeholder(name);
  };
  const named = (label, v) => {
    const m = /^((?:Bearer|Basic|Token|ApiKey)\s+)(.+)$/i.exec(v);
    if (m) return m[1] + hide(label, m[2]);
    const isPath = /^(?:\{\{TWINSETUP:HOME|~[\\/]|\/|[A-Za-z]:[\\/])/.test(v) && /(?:file|path|dir|credentials)$/i.test(label);
    if (isPath || /^(?:true|false|\d{0,6})$/i.test(v)) return v;
    // AUTH_TYPE, TOKEN_URL and the like describe a key; only a key inside them is hidden.
    if (/(?:type|mode|method|provider|url|uri|endpoint|host)$/i.test(label)) return inString(label, v);
    return hide(label, v);
  };

  const inString = (label, s) => {
    let out = s.replace(/[a-z][a-z0-9+.\-]*:\/\/[^\s"'<>]+/gi, (url) => inUrl(label, url));
    for (const re of PATTERNS) out = out.replace(re, (m) => hide(label, m));
    return looksRandom(out) ? hide(label, out) : out;
  };
  const inUrl = (label, url) => {
    const m = /^([a-z][a-z0-9+.\-]*:\/\/)([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(url);
    if (!m) return url;
    let [, scheme, host, path, query = '', hash = ''] = m;
    const at = host.lastIndexOf('@');
    if (at >= 0) {
      const user = host.slice(0, at);
      const colon = user.startsWith('{{') ? -1 : user.indexOf(':');
      const safe = colon >= 0 ? `${user.slice(0, colon)}:${hide(`${label}.password`, user.slice(colon + 1))}` : hide(`${label}.user`, user);
      host = `${safe}@${host.slice(at + 1)}`;
    }
    path = path.split('/').map((seg) => {
      if (seg.includes('{{')) return seg;
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg);
      const long = seg.length >= 20 && /\d/.test(seg) && /[A-Za-z]/.test(seg) && /^[A-Za-z0-9_\-=]+$/.test(seg)
        && (looksRandom(seg) || (!/^[a-z0-9]+(?:[\-_][a-z0-9]+)+$/.test(seg) && entropy(seg) >= 3.5));
      return uuid || long ? hide(`${label}.path`, seg) : seg;
    }).join('/');
    query = query.replace(/([?&])([^=&]+)=([^&]*)/g, (x, sep, k, v) => {
      if (v.includes('{{') || isReference(v)) return x;
      return isSecretName(k) || /^(?:k|sig|code)$/i.test(k) || looksRandom(v) ? `${sep}${k}=${hide(k, v)}` : x;
    });
    return scheme + host + path + query + hash;
  };

  const inArgs = (args) => args.map((arg, i) => {
    if (typeof arg !== 'string') return walk('arg', arg);
    const prev = i > 0 && typeof args[i - 1] === 'string' ? args[i - 1] : '';
    if (/^-{1,2}[\w\-]+$/.test(prev) && isSecretName(prev) && !arg.startsWith('-')) return named(prev, arg);
    let m = /^(--?[\w\-.]+|[A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(arg);
    if (m && isSecretName(m[1])) return `${m[1]}=${named(m[1], m[2])}`;
    m = /^([A-Za-z][A-Za-z0-9\-_]*)(:\s*)([\s\S]+)$/.exec(arg);
    if (m && isSecretName(m[1]) && !m[3].startsWith('//')) return m[1] + m[2] + named(m[1], m[3]);
    return inString(`arg${i + 1}`, arg);
  });

  const walk = (key, v) => {
    if (typeof v === 'string') return isSecretName(key) ? named(key, v) : inString(key, v);
    if (Array.isArray(v)) return key === 'args' ? inArgs(v) : v.map((x) => walk(key, x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(k, x)]));
    return v;
  };
  const value = Object.fromEntries(Object.entries(server).map(([k, v]) => [k, k === 'url' && typeof v === 'string' ? inString('url', v) : walk(k, v)]));
  return { value, secrets };
}
