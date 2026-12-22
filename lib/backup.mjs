// Every change is written down first, so it can be put back exactly. Plus the lock.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFile, writeJson, readJson } from './common.mjs';
import { setKey, parseObject } from './jsonedit.mjs';
import { sha, readText } from './machine.mjs';

const backupsDir = (ctx) => path.join(ctx.dataDir, 'backups');
const journalFile = (dir) => path.join(dir, 'journal.json');

export function listBackups(ctx) {
  let names = [];
  try { names = fs.readdirSync(backupsDir(ctx)).sort(); } catch { return []; }
  return names.map((n) => path.join(backupsDir(ctx), n)).filter((d) => fs.existsSync(journalFile(d)));
}

function newBackupDir(ctx) {
  fs.mkdirSync(backupsDir(ctx), { recursive: true, mode: 0o700 });
  const last = listBackups(ctx).map((d) => path.basename(d)).pop() || '';
  let stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (last.slice(0, stamp.length) > stamp) stamp = last.slice(0, stamp.length); // the clock went back
  for (let i = 0; ; i++) {
    const dir = path.join(backupsDir(ctx), `${stamp}-${String(i).padStart(3, '0')}`);
    try { fs.mkdirSync(dir, { mode: 0o700 }); return dir; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}

// The JSON changes, applied to the text as it is now.
function editJson(text, ops, file) {
  let out = text;
  for (const op of ops) {
    if (op.name === undefined) out = setKey(out, op.key, op.value, file);
    else {
      const data = parseObject(out, file);
      const map = { ...(data[op.key] || {}) };
      if (op.value === undefined) delete map[op.name]; else map[op.name] = op.value;
      out = setKey(out, op.key, Object.keys(map).length || data[op.key] ? map : undefined, file);
    }
  }
  return out;
}

const fileMode = (p) => { try { return fs.statSync(p).mode & 0o777; } catch { return null; } };

// ops come from prepare(). baseBefore is what state.json held for the touched ids.
export function applyOps(ctx, ops, { baseBefore = {}, label = 'sync', onPending = () => {}, testHook = () => {} } = {}) {
  if (!ops.length) return null;
  const jsonFiles = new Map();
  for (const op of ops.filter((o) => o.type === 'json')) jsonFiles.set(op.path, [...(jsonFiles.get(op.path) || []), op]);
  const jsonWrites = [];
  for (const [file, list] of jsonFiles) {
    const before = readText(file);
    const after = editJson(before, list, file);
    if (after === before || (before === null && list.every((o) => o.value === undefined))) continue;
    jsonWrites.push({ file, list, before, after });
  }
  const fileOps = ops.filter((o) => o.type === 'file');
  if (!jsonWrites.length && !fileOps.length) return null;

  const dir = newBackupDir(ctx);
  const journal = { label, files: [], json: [], dirs: [], base: baseBefore };
  let n = 0;
  const save = (data) => { const name = `${n++}.bak`; fs.writeFileSync(path.join(dir, name), data, { mode: 0o600 }); return name; };
  for (const { file, list, before, after } of jsonWrites) {
    const data = parseObject(before, file);
    const keys = list.map((o) => {
      const holder = o.name === undefined ? data : data[o.key] || {};
      const k = o.name === undefined ? o.key : o.name;
      return { key: o.key, name: o.name, had: Object.hasOwn(holder, k), value: holder[k], hadParent: Object.hasOwn(data, o.key) };
    });
    journal.json.push({ path: file, existed: before !== null, blob: before === null ? null : save(before), after: sha(after), keys });
    if (before === null) noteNewDirs(journal, file);
  }
  for (const op of fileOps) {
    const existed = fs.existsSync(op.path);
    journal.files.push({ path: op.path, existed, blob: existed ? save(fs.readFileSync(op.path)) : null, mode: fileMode(op.path) });
    if (op.data !== null) noteNewDirs(journal, op.path);
  }
  writeJson(journalFile(dir), journal, 0o600);
  onPending(dir);

  try {
    // Config files first: they are live, and if one moved under us nothing else is touched.
    for (const w of jsonWrites) {
      testHook('before-json', w.file);
      if (readText(w.file) !== w.before) throw new Error(`${w.file} changed while TwinSetup was working. Close Claude, then try again.`);
      writeFile(w.file, w.after, w.before === null ? 0o600 : undefined);
    }
    for (const op of fileOps) {
      testHook('before-file', op.path);
      if (op.data === null) { fs.rmSync(op.path, { force: true }); pruneEmpty(path.dirname(op.path), op.stop); }
      else {
        const old = fileMode(op.path);
        let mode = old ?? (op.exec ? 0o755 : 0o644);
        if (op.exec) mode |= 0o100;
        writeFile(op.path, op.data, mode);
        if (ctx.platform !== 'win32') fs.chmodSync(op.path, mode);
      }
    }
  } catch (e) {
    if (e.code !== 'CRASH_TEST') { restore(ctx, dir); markUndone(dir); }
    throw e;
  }
  return dir;
}

function noteNewDirs(journal, file) {
  for (let d = path.dirname(file); !fs.existsSync(d) && d !== path.dirname(d); d = path.dirname(d)) {
    if (!journal.dirs.includes(d)) journal.dirs.push(d);
  }
}

function pruneEmpty(dir, stop) {
  for (let d = dir; stop && d.startsWith(stop + path.sep); d = path.dirname(d)) {
    try { fs.rmdirSync(d); } catch { return; }
  }
}

// Put one backup back. What is there now is kept next to it in "replaced".
export function restore(ctx, dir) {
  const journal = readJson(journalFile(dir));
  const read = (name) => fs.readFileSync(path.join(dir, name));
  const keep = path.join(dir, 'replaced');
  let n = 0;
  const setAside = (p) => {
    if (!fs.existsSync(p)) return;
    fs.mkdirSync(keep, { recursive: true, mode: 0o700 });
    writeFile(path.join(keep, `${n++}-${path.basename(p)}`), fs.readFileSync(p), 0o600);
  };
  for (const f of journal.files) {
    const now = fs.existsSync(f.path) ? fs.readFileSync(f.path) : null;
    if (!f.existed) { if (now) { setAside(f.path); fs.rmSync(f.path, { force: true }); } continue; }
    const old = read(f.blob);
    if (!now?.equals(old)) { setAside(f.path); writeFile(f.path, old, f.mode ?? undefined); }
    if (ctx.platform !== 'win32' && f.mode !== null) fs.chmodSync(f.path, f.mode);
  }
  for (const j of journal.json) {
    const now = readText(j.path);
    if (now === null) { if (j.existed) writeFile(j.path, read(j.blob), 0o600); continue; }
    if (sha(now) === j.after) {
      setAside(j.path);
      if (j.existed) writeFile(j.path, read(j.blob)); else fs.rmSync(j.path, { force: true });
      continue;
    }
    if (j.existed && now === read(j.blob).toString('utf8')) continue;
    // The file has moved on since (Claude writes to it often): put back only our keys.
    setAside(j.path);
    let text = editJson(now, j.keys.map((k) => ({ key: k.key, name: k.name, value: k.had ? k.value : undefined })), j.path);
    for (const k of j.keys) {
      const data = parseObject(text, j.path);
      if (!k.hadParent && data[k.key] && !Object.keys(data[k.key]).length) text = setKey(text, k.key, undefined, j.path);
    }
    writeFile(j.path, text);
  }
  for (const d of [...journal.dirs].sort((a, b) => b.length - a.length)) { try { fs.rmdirSync(d); } catch { /* not empty */ } }
  return journal;
}

export function markUndone(dir) {
  const journal = readJson(journalFile(dir));
  writeJson(journalFile(dir), { ...journal, undone: true }, 0o600);
}
export const readJournal = (dir) => readJson(journalFile(dir));

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Only one TwinSetup at a time. Returns a release function, or null if busy.
export function lock(ctx) {
  fs.mkdirSync(ctx.dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(ctx.dataDir, 'lock');
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let pid = 0, age = 0;
      try { pid = Number(fs.readFileSync(file, 'utf8')); age = Date.now() - fs.statSync(file).mtimeMs; } catch { continue; }
      // A leftover from a crash or a restart: the process is gone, or it is very old.
      const beforeRestart = age > os.uptime() * 1000 + 60000;
      const stale = beforeRestart || age > 12 * 3600000 || (pid > 0 ? !alive(pid) : age > 10000);
      if (!stale) return null;
      const aside = `${file}.${process.pid}`;
      try { fs.renameSync(file, aside); fs.rmSync(aside, { force: true }); } catch { /* someone else did */ }
    }
  }
  return null;
}
