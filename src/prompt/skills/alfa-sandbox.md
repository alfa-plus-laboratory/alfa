---
name: alfa-sandbox
description: what alfa's commands and file tools can reach (folders outside the project, the shell sandbox, $TMPDIR, SSH hosts), and bubblewrap errors on Ubuntu
---

# What commands and file tools can reach

Three things are separate: approving a call, opening a folder, and the shell sandbox. Approving a command does not open a folder, and trusting a project does not change the sandbox. Call the `environment` tool for the current state before you explain it.

## Folders outside the workspace

A file tool that is given an outside path asks the user for it, so make the call instead of asking in chat. The user chooses: once, this session, or always for this workspace. Approving a file opens that file, not its folder.

- `/access` lists what is open.
- `/access add read|write session|persistent /absolute/folder` opens a folder with everything in it.
- `/access revoke /path` or `/access revoke all` closes it again and stops running work.

alfa's own settings and keys stay closed, and so do system paths for writing.

## The shell sandbox

It is off by default and marked experimental. The user switches it in `/settings` → OS sandbox or with `/sandbox on|off`. It holds in every permission mode. There is no command-line flag and no environment variable for it: `--no-sandbox`, `ALFA_SANDBOX`, `sandbox.enabled` and `--dangerously-skip-permissions` do not exist here.

When it is on, shell commands, background jobs and checks, also those of subagents, reach the installed programs, the workspace, `$TMPDIR` and the folders from `/access`, and write only to the last three. Secret files are hidden from them: `.env`, keys, `~/.ssh`, cloud credentials. What git or alfa would run or load later is read-only for them: `.git/config`, `.git/hooks` and `.alfa`. So `git remote add` and `git push -u` fail there, unless the user opens `.git` with `/access add write`. The network stays open. File tools, MCP servers and extensions run outside it, so a file that `read` can open may still be closed to the shell.

`Permission denied`, `EPERM` or `EACCES` alone does not show that the sandbox is the cause. Look at the file's own permissions and at `environment` first. If a command needs another folder, offer `/access add`; switching the sandbox off is not the first answer.

macOS uses Seatbelt and Linux uses bubblewrap. Without a working one, shell commands are refused while the sandbox is on. On macOS `ps` and `top` do not run in it, a program that writes to its own cache in `~/Library` or `~/.cache` may complain, and a line about `xcrun_db` from git or the compilers is harmless. A closed file is refused there instead of missing, so Bun stops with `EPERM` in a folder with a `.env`: run it as `bun --no-env-file …`. `mktemp` needs a template, `mktemp "$TMPDIR/x.XXXXXX"`.

### `setting up uid map: Permission denied`

On Ubuntu 23.10 and later AppArmor stops bubblewrap. Three ways out, all the user's decision:

1. This profile in `/etc/apparmor.d/bwrap`, loaded with `sudo apparmor_parser -r /etc/apparmor.d/bwrap`; then start alfa again.

```
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
```

2. `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`, which lifts the limit for every program on the machine.
3. Switching the sandbox off.

The first two are root commands: show them and let the user run them.

## Temporary files

The shell's `$TMPDIR` and the file tools share one temporary folder, named in the environment block. Copy paths from tool results as they are instead of guessing `/tmp`.

## SSH hosts

Not on Windows yet. The `ssh` tool uses the user's own OpenSSH setup outside the sandbox and never shows key contents. `inspect` reads the configuration without connecting; `run` with the command `true` tests the connection. Outside auto and bypass mode the first use of a host asks, once or for this conversation. `/ssh` lists these hosts, and `/ssh revoke HOST` or `/ssh revoke all` ends the grant; they are never saved. A `ProxyCommand` or `Match exec` in the configuration runs on this machine and is covered by the same yes.
