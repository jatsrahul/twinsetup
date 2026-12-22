# TwinSetup

Keep your Claude and Codex setup the same on your Mac and your Windows laptop,
with the file paths fixed for each and your keys never leaving the computer.

For people who use Claude Code, the Claude desktop app or Codex on two
computers and are tired of the setups drifting apart.

> Unofficial community tool. Not made by or affiliated with Anthropic, OpenAI,
> Apple or Microsoft.

## Install

**Mac**: open Terminal, paste this line, press Return.

```bash
curl -fsSL https://raw.githubusercontent.com/jatsrahul/twinsetup/main/install.sh | bash
```

**Windows**: open PowerShell, paste this line, press Enter.

```powershell
irm https://raw.githubusercontent.com/jatsrahul/twinsetup/main/install.ps1 | iex
```

No administrator password is needed. Do this on both computers.

## Set it up

Pick a place both computers can see. **It will hold your prompts and settings,
so use a private one.**

```bash
twinsetup link "<a folder in iCloud Drive, OneDrive, Dropbox, Google Drive or a network share>"
# or your own PRIVATE git repository, using the git sign-in you already have:
twinsetup link https://github.com/<you>/<private-repo>.git
```

Then run `twinsetup sync` on the first computer, and after your cloud folder
has caught up, on the second. It shows everything before it does it.

## What it does

| Carried | Notes |
| --- | --- |
| `CLAUDE.md`, rules, agents, commands, skills, output styles | From `~/.claude` (or `CLAUDE_CONFIG_DIR`). Each skill folder is one item |
| Chosen settings | Model, permissions, ordinary `env` entries, plugins, marketplaces, language and a few more |
| Hooks and status line | Only when they run `node`, `npx` or `python` on files in your `skills` or `hooks` folders |
| MCP servers | Your user-level servers in Claude Code and the Claude desktop app |
| Codex | `AGENTS.md`, prompts and skills from `~/.codex` (or `CODEX_HOME`). **Not** `config.toml` |

For each computer it also:

- rewrites your home folder, so `/Users/you` and `C:\Users\you` swap over;
- adds `cmd /c` in front of `npx` and friends on Windows, and removes it on Mac;
- holds back a server whose program is not there ("not on this machine").

## What never leaves your computer

- **Keys, tokens and passwords.** They are replaced by a named blank. On the
  other computer your own value is kept, or you are asked once:
  `twinsetup key <NAME>` (typed hidden, saved only there).
- **Sign-ins, chats, history, trusted folders** and everything else in
  `~/.claude.json` apart from the server list.
- A skill or text file that seems to contain a key is not copied at all. You get
  the file and line number, never the value.
- `.env` files, key files, `node_modules`, `.git`, anything over 5 MB, and
  skills the app syncs by itself.

Finding keys works by names and known patterns. It catches the usual ones, but
no scanner catches everything: do not write passwords into prompts.

## Commands

| Command | What it does |
| --- | --- |
| `twinsetup status` | What is different, in plain words |
| `twinsetup sync` | Preview, then copy both ways. `--dry-run` only previews, `--yes` does not ask |
| `twinsetup push`, `twinsetup pull` | Copy one way |
| `twinsetup conflicts` | Items changed on both computers |
| `twinsetup resolve <id> --mine` or `--theirs` | Choose the winner |
| `twinsetup key <NAME>` | Give this computer a key |
| `twinsetup skip <id>`, `include <id>` | Leave an item (or `claude/skills`) out on this computer |
| `twinsetup remove <id>` | Remove an item from both computers |
| `twinsetup undo` | Put back what the last change replaced |
| `twinsetup auto on`, `auto off` | Sync when you sign in |
| `twinsetup unlink` | Stop using the shared place |
| `twinsetup uninstall` | Remove TwinSetup |

## Safety

- **Changed on both sides**: neither is touched until you choose.
- **Deleted on one side** is never treated as a removal. Use `twinsetup remove`.
  The other computer asks, then moves its copy to the backup folder.
- **Anything that runs programs or allows more** (servers, hooks, plugins, `env`
  entries, new permission rules, tool grants in a skill or command) is listed
  separately with the exact command, and needs your yes.
- **Sign-in sync** applies only ordinary content changes. The rest waits, with a
  notification. It never does the first sync.
- Every change is backed up first. A change cut off halfway is put back on the
  next run.
- A shared folder that is still syncing is refused, not half applied.

## What it touches

| Path | What it is |
| --- | --- |
| `~/.twinsetup` | The app, settings, your typed keys and the backups |
| The files listed above | Only when you sync |
| Your shell profile, or your user PATH on Windows | So `twinsetup` works |
| A login item (Mac) or Startup shortcut (Windows) | Only after `auto on` |
| `<your folder>/TwinSetup`, or your repository | The shared copy |

The backups are copies of your own files, config files included, so they can
contain keys. They stay on this computer and are not tidied away for you.

TwinSetup needs no account. It goes online only to install, to talk to your git
repository, and to ask GitHub whether that repository is public (it refuses a
public one unless you use `--allow-public`; other hosts are not checked).

## Limits

- Both computers should run the same TwinSetup version.
- In Markdown and scripts only the home folder is rewritten. A path written as
  `/Users/you/a/b` becomes `C:\Users\you/a/b`, which Windows accepts.
  The other way round, `C:\Users\you\a\b` becomes `/Users/you\a\b`, which a Mac
  does not follow, so write paths with `/` in files you share.
- Project folders (`.claude` inside a project) are not carried. Use git there.
- A skill containing a link to elsewhere is not followed.
- Close Claude if a sync says a config file changed while it was working.
- Git must be installed for the repository option.

## Uninstall

```bash
twinsetup uninstall
```

It removes the app, the sign-in job and the PATH entry. What was synced stays.
Backups that hold earlier versions of your files are moved to a folder in your
home directory, and it tells you which (`--delete-backups` deletes them
instead). The shared copy is not touched.

## Check it yourself

```bash
git clone https://github.com/jatsrahul/twinsetup.git && cd twinsetup
node --test "test/*.test.mjs"
```

The tests imitate a Mac and a Windows home folder side by side.
`node test/e2e.mjs` runs the real installer against two throwaway home folders;
on Windows it adds to your user PATH and removes it again. On a computer where
you already use TwinSetup, leave that one to the build check: on a Mac it would
stop your running sign-in job.

## Licence

MIT. See [LICENSE](LICENSE).
