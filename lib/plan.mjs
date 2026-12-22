// Three way comparison: last agreed, here, shared copy. Pure function.
export const isSkipped = (skip, id) => skip.some((s) => id === s || id.startsWith(`${s.replace(/\/$/, '')}/`));

// base: { id: { h, history } }. here: Map id -> hash. Returns [{ id, action }].
export function makePlan({ base, here, items, tombstones, skip = [], blocked = () => null }) {
  const ids = new Set([...here.keys(), ...items.keys(), ...tombstones.keys()]);
  const plan = [];
  for (const id of [...ids].sort()) {
    const h = here.get(id), there = items.get(id), gone = tombstones.get(id), was = Object.hasOwn(base, id) ? base[id] : null;
    const add = (action, extra = {}) => plan.push({ id, action, here: h, there: there?.hash, ...extra });
    if (isSkipped(skip, id)) continue;
    if (blocked(id)) { add('stays', { why: blocked(id) }); continue; }
    if (gone) {
      if (!h) continue;
      if (h === gone.hash || h === was?.h) add('remove');
      else if (was) add('conflict', { removed: true });
      else if (gone.history.includes(h)) add('remove');
      else add('push');
    } else if (h && there) {
      if (h === there.hash) add('same');
      else if (!was) add('conflict');
      else if (h === was.h) {
        // Did the shared version grow out of ours, or did our change get lost on the way?
        if (there.history.includes(was.h)) add('pull');
        else if (was.history.includes(there.hash)) add('push');
        else add('conflict');
      } else if (there.hash === was.h || was.history.includes(there.hash)) add('push');
      else add('conflict');
    } else if (h) add('push');
    else if (there) add(was && was.h === there.hash ? 'missing' : 'pull');
  }
  return plan;
}
