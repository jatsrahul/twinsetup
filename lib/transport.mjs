// The two kinds of shared place: a folder both computers see, or a private git repository.
import fs from 'node:fs';
import path from 'node:path';
import { run } from './common.mjs';

export function isGitAddress(place) {
  if (/^(?:https?|ssh|git|file):\/\//i.test(place) || /^[\w.\-]+@[\w.\-]+:/.test(place)) return true;
  if (/\.git[\\/]?$/i.test(place)) return true;
  return fs.existsSync(path.join(place, 'HEAD')) && fs.existsSync(path.join(place, 'objects'));
}

export function githubRepo(address) {
  const m = /^(?:https?:\/\/(?:[^@/]*@)?(?:www\.)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(address);
  return m ? `${m[1]}/${m[2]}` : null;
}

export function gitTransport(address, clone) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  // No line ending changes and no links: the files must arrive exactly as written.
  const safe = ['-c', 'core.autocrlf=false', '-c', 'core.symlinks=false', '-c', `core.hooksPath=${path.join(clone, '.git', 'no-hooks')}`, '-c', 'commit.gpgsign=false'];
  const git = (args, cwd = clone) => run('git', [...safe, ...args], { cwd, env, timeout: 120000 });
  const must = (args, what, cwd) => {
    const r = git(args, cwd);
    if (r.ok) return r;
    if (r.code === null && /ENOENT/.test(r.err)) throw new Error('Git is not installed on this computer. Install it, then try again.');
    throw new Error(`${what} failed. Git said: ${r.err.split('\n').slice(-3).join(' ')}\nCheck that you can sign in to this repository with git on this computer.`);
  };
  const branch = () => git(['symbolic-ref', '--short', 'HEAD']).out || 'main';
  const has = (ref) => git(['rev-parse', '--verify', '-q', ref]).ok;
  return {
    dir: clone,
    ensure() {
      if (fs.existsSync(path.join(clone, '.git')) && git(['remote', 'get-url', 'origin']).ok && git(['config', 'twinsetup.address']).out === address) return;
      fs.rmSync(clone, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(clone), { recursive: true });
      must(['clone', '--quiet', '--', address, clone], 'Downloading the shared repository', path.dirname(clone));
      must(['config', 'core.autocrlf', 'false'], 'Setting up git');
      must(['config', 'core.symlinks', 'false'], 'Setting up git');
      must(['config', 'twinsetup.address', address], 'Setting up git');
      if (!has('HEAD')) must(['symbolic-ref', 'HEAD', 'refs/heads/main'], 'Setting up git');
    },
    // The clone is only a cache: always start from what the server has.
    refresh() {
      this.ensure();
      fs.rmSync(path.join(clone, '.git', 'index.lock'), { force: true }); // left by a crash; we hold our own lock
      must(['fetch', '--quiet', '--prune', 'origin'], 'Reading the shared repository');
      const remote = `refs/remotes/origin/${branch()}`;
      if (has(remote)) must(['reset', '--quiet', '--hard', remote], 'Updating the local copy');
      else if (has('HEAD')) {
        must(['update-ref', '-d', 'HEAD'], 'Updating the local copy');
        git(['rm', '-r', '--cached', '--quiet', '.']);
      }
      must(['clean', '-qfdx'], 'Updating the local copy');
    },
    // Returns 'ok' or 'rejected' (someone else pushed first).
    publish() {
      must(['add', '-A', '-f'], 'Saving the change');
      if (has('HEAD') && git(['diff', '--cached', '--quiet']).ok) return 'ok';
      must(['-c', 'user.name=TwinSetup', '-c', 'user.email=twinsetup@localhost', 'commit', '--quiet', '-m', 'TwinSetup sync'], 'Saving the change');
      const r = git(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch()}`]);
      if (r.ok) return 'ok';
      if (/\[rejected\]|non-fast-forward|fetch first|cannot lock ref|failed to update ref|incorrect old value/i.test(r.err)) return 'rejected';
      throw new Error(`Sending to the shared repository failed. Git said: ${r.err.split('\n').slice(-3).join(' ')}`);
    },
  };
}

export function folderTransport(dir) {
  return {
    dir,
    ensure() {
      if (!fs.existsSync(path.dirname(dir))) throw new Error(`The shared folder ${path.dirname(dir)} is not there. Is your cloud folder signed in, or the drive connected?`);
    },
    refresh() { this.ensure(); },
    publish: () => 'ok',
  };
}
