// The shared copy: manifest.json plus files named by the hash of what is in them.
// Nothing in it is trusted. A half synced folder is refused.
import fs from 'node:fs';
import path from 'node:path';
import { writeFile, writeJson } from './common.mjs';
import { sha, itemHash, validId, isJsonId, safeRel, skippedRel, claudeShared } from './machine.mjs';
import { checkItemValue } from './portable.mjs';

export class Waiting extends Error {
  constructor(why) { super(`The shared copy is not complete yet (${why}). Wait for your cloud folder to finish syncing, then try again. Nothing was changed.`); }
}
const HEX = /^[0-9a-f]{64}$/;
const HISTORY = 60;
export const emptyBundle = () => ({ items: new Map(), tombstones: new Map() });

export function conflictCopies(dir) {
  const out = [];
  for (const d of [dir, path.join(dir, 'files')]) {
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) if (/conflicted copy|sync-conflict| \d+(\.\w+)?$| \(\d+\)(\.\w+)?$|^manifest-.+\.json$/i.test(n)) out.push(path.join(d, n));
  }
  return out;
}

function readPlain(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw new Error(`The shared copy holds something that is not a plain file: ${file}. Nothing was changed.`);
  if (st.size > 6 * 1024 * 1024) throw new Error(`The shared copy holds a file that is too large: ${file}. Nothing was changed.`);
  return fs.readFileSync(file);
}

export function loadBundle(dir, ctx) {
  const bundle = emptyBundle();
  const manifestFile = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return { ...bundle, fresh: true }; }
    if (names.some((n) => n.endsWith('.icloud') || n === 'files')) throw new Waiting('the list of items has not arrived');
    return { ...bundle, fresh: true };
  }
  let manifest;
  try { manifest = JSON.parse(readPlain(manifestFile).toString('utf8')); } catch (e) {
    if (e instanceof SyntaxError) throw new Waiting('the list of items cannot be read');
    throw e;
  }
  const refuse = (why) => { throw new Error(`The shared copy was refused: ${why}. Nothing was changed.`); };
  const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (manifest?.format !== 1 || !plain(manifest.items) || !plain(manifest.tombstones)) refuse('it is not a TwinSetup list this version understands');
  const blobs = path.join(dir, 'files');
  if (fs.existsSync(blobs) && !fs.lstatSync(blobs).isDirectory()) refuse('its "files" folder is a link');

  const seen = new Set();
  const history = (e) => (Array.isArray(e.history) ? e.history.filter((h) => HEX.test(h)).slice(-HISTORY) : []);
  for (const [id, entry] of Object.entries(manifest.items)) {
    if (!validId(ctx, id)) refuse(`it has an item with an unsafe name (${JSON.stringify(id).slice(0, 80)})`);
    if (seen.has(id.toLowerCase())) refuse(`two items differ only in capital letters (${id})`);
    seen.add(id.toLowerCase());
    if (!entry || !HEX.test(entry.hash) || !plain(entry.files)) refuse(`the entry for ${id} is broken`);
    const files = new Map();
    const lower = new Set();
    for (const [rel, f] of Object.entries(entry.files)) {
      if (!safeRel(rel) || skippedRel(rel) || lower.has(rel.toLowerCase())) refuse(`${id} has an unsafe file name`);
      lower.add(rel.toLowerCase());
      if (!f || !HEX.test(f.sha)) refuse(`the entry for ${id} is broken`);
      const blob = path.join(blobs, f.sha);
      if (!fs.existsSync(blob)) throw new Waiting(`part of ${id} has not arrived`);
      const data = readPlain(blob);
      if (sha(data) !== f.sha) throw new Waiting(`part of ${id} is only half there`);
      files.set(rel, { data, exec: f.exec === true });
    }
    for (const rel of lower) for (const other of lower) if (other.startsWith(`${rel}/`)) refuse(`${id} has a file and a folder with one name`);
    if (!files.size) refuse(`${id} is empty`);
    if (!/^(?:claude|codex)\/skills\//.test(id) && files.size !== 1) refuse(`${id} should be a single file`);
    let item;
    if (isJsonId(id)) {
      if (files.size !== 1 || !files.has('value.json')) refuse(`the entry for ${id} is broken`);
      let value;
      try { value = JSON.parse(files.get('value.json').data.toString('utf8')); checkItemValue(id, value, ctx, claudeShared(ctx)); }
      catch (e) { refuse(`${id} ${e instanceof SyntaxError ? 'cannot be read' : e.message}`); }
      item = { id, type: 'json', value };
    } else item = { id, type: 'files', files };
    if (itemHash(item) !== entry.hash) throw new Waiting(`${id} does not match the list`);
    bundle.items.set(id, { ...item, hash: entry.hash, history: history(entry) });
  }
  for (const [id, t] of Object.entries(manifest.tombstones)) {
    if (!validId(ctx, id) || !t || !HEX.test(t.hash)) refuse('its list of removed items is broken');
    if (!bundle.items.has(id)) bundle.tombstones.set(id, { hash: t.hash, history: history(t) });
  }
  return bundle;
}

export const itemFiles = (item) => (item.type === 'json'
  ? new Map([['value.json', { data: Buffer.from(JSON.stringify(item.value, null, 2) + '\n'), exec: false }]])
  : item.files);

// Put an item into the bundle, remembering which versions came before it.
export function putItem(bundle, item) {
  const prev = bundle.items.get(item.id) || bundle.tombstones.get(item.id);
  const hash = itemHash(item);
  const history = prev ? [...prev.history, prev.hash].filter((h) => h !== hash).slice(-HISTORY) : [];
  let files = item.files;
  const old = bundle.items.get(item.id);
  // Windows cannot see the "can run" mark, so keep what the Mac recorded.
  if (files && old?.files) files = new Map([...files].map(([rel, f]) => [rel, { ...f, exec: f.exec || !!old.files.get(rel)?.exec }]));
  bundle.items.set(item.id, { ...item, ...(files ? { files } : {}), hash, history });
  bundle.tombstones.delete(item.id);
}

export function removeItem(bundle, id) {
  const prev = bundle.items.get(id);
  if (!prev) return;
  bundle.tombstones.set(id, { hash: prev.hash, history: prev.history });
  bundle.items.delete(id);
}

export function writeBundle(dir, bundle) {
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  const manifest = { format: 1, items: {}, tombstones: {} };
  const used = new Set();
  for (const id of [...bundle.items.keys()].sort()) {
    const item = bundle.items.get(id);
    const files = {};
    for (const [rel, f] of itemFiles(item)) {
      const name = sha(f.data);
      used.add(name);
      files[rel] = f.exec ? { sha: name, exec: true } : { sha: name };
      const blob = path.join(dir, 'files', name);
      // Never write through a link someone left in the shared folder.
      try { if (fs.lstatSync(blob).isSymbolicLink()) fs.rmSync(blob); } catch { /* not there yet */ }
      if (!fs.existsSync(blob) || sha(fs.readFileSync(blob)) !== name) writeFile(blob, f.data);
    }
    manifest.items[id] = { hash: item.hash, history: item.history, files };
  }
  for (const id of [...bundle.tombstones.keys()].sort()) manifest.tombstones[id] = bundle.tombstones.get(id);
  // The list goes last, so a half written copy is never mistaken for a whole one.
  writeJson(path.join(dir, 'manifest.json'), manifest);
  const readme = path.join(dir, 'README.txt');
  if (!fs.existsSync(readme)) writeFile(readme, 'This folder is made by TwinSetup. It holds your prompts and settings, so keep it private.\n');
  const attrs = path.join(dir, '.gitattributes');
  if (!fs.existsSync(attrs)) writeFile(attrs, '* -text\n');
  // Old versions are tidied away after a week, long after every computer has moved on.
  for (const name of fs.readdirSync(path.join(dir, 'files'))) {
    const file = path.join(dir, 'files', name);
    if (HEX.test(name) && !used.has(name) && Date.now() - fs.statSync(file).mtimeMs > 7 * 864e5) fs.rmSync(file, { force: true });
  }
}
