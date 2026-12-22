// Change one top-level key of a JSON file and leave every other byte alone.
const ws = (t, i) => { while (' \t\r\n\uFEFF'.includes(t[i]) && i < t.length) i++; return i; };
function stringEnd(t, i) {
  for (i++; i < t.length; i++) { if (t[i] === '\\') i++; else if (t[i] === '"') return i + 1; }
  throw new Error('unfinished text');
}
function valueEnd(t, i) {
  if (t[i] === '"') return stringEnd(t, i);
  if (t[i] === '{' || t[i] === '[') {
    let depth = 0;
    for (; i < t.length; i++) {
      if (t[i] === '"') { i = stringEnd(t, i) - 1; continue; }
      if (t[i] === '{' || t[i] === '[') depth++;
      else if (t[i] === '}' || t[i] === ']') { if (--depth === 0) return i + 1; }
    }
    throw new Error('unfinished block');
  }
  while (i < t.length && !',}] \t\r\n'.includes(t[i])) i++;
  return i;
}

export function parseObject(text, file) {
  if (!text || !text.replace(/^\uFEFF/, '').trim()) return {};
  let data;
  // The parser's own message can quote the file, which may hold keys. Keep it out.
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error(`${file} is not valid JSON. Fix it and try again. Nothing was changed.`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} is not a settings file. Nothing was changed.`);
  return data;
}

// value === undefined removes the key.
export function setKey(text, key, value, file = 'The file') {
  if (!text || !text.replace(/^\uFEFF/, '').trim()) text = '{}\n';
  parseObject(text, file);
  const entries = [];
  const open = ws(text, 0);
  let i = ws(text, open + 1);
  while (text[i] === '"') {
    const keyEnd = stringEnd(text, i);
    const name = JSON.parse(text.slice(i, keyEnd));
    const start = ws(text, ws(text, keyEnd) + 1);
    const end = valueEnd(text, start);
    entries.push({ name, from: i, start, end });
    i = ws(text, end);
    if (text[i] === ',') i = ws(text, i + 1);
  }
  const at = entries.map((e) => e.name).lastIndexOf(key);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const unit = entries.length ? (/\n([ \t]+)$/.exec(text.slice(0, entries[0].from))?.[1] ?? '') : '  ';
  const render = () => (unit ? JSON.stringify(value, null, unit).split('\n').join(eol + unit) : JSON.stringify(value));
  if (at >= 0 && value !== undefined) return text.slice(0, entries[at].start) + render() + text.slice(entries[at].end);
  if (at >= 0) {
    const e = entries[at];
    if (at > 0) return text.slice(0, entries[at - 1].end) + text.slice(e.end);
    if (entries.length > 1) return text.slice(0, e.from) + text.slice(entries[1].from);
    return text.slice(0, open + 1) + text.slice(ws(text, e.end));
  }
  if (value === undefined) return text;
  const pair = `${JSON.stringify(key)}: ${render()}`;
  if (entries.length) {
    const last = entries[entries.length - 1];
    return `${text.slice(0, last.end)},${unit ? eol + unit : ' '}${pair}${text.slice(last.end)}`;
  }
  return `${text.slice(0, open + 1)}${eol}  ${pair}${eol}${text.slice(ws(text, open + 1))}`;
}
