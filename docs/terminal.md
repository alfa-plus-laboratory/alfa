# alfa in the terminal

The conversation goes into the terminal's own scrollback and stays there: answers, diffs, errors, and what you approved. Only the last rows, with the current action and your input, are drawn again. So scrolling, selecting and copying work as they always do, also over SSH and in tmux. `/detail` shows a tool call in full, `/jobs` and `/agents` the background work.

The pictures below are sketches: the wording depends on your language and the width of the terminal.

Idle:
```text
The parser now preserves empty values.
› tip /resume picks up an earlier session
```

While it works:
```text
  ▰▰▰▰▱▱▱▱▱▱ 2/5 ▸ run the serializer tests
  agents ◌●● 2 running · 1 suspended
  jobs 1 running · bun run dev
  ⢎⡱⣇ thinking · 12s · esc to interrupt
  ┆ …the empty value case goes through a different branch, so the fix
  ┆ belongs in parseValue, not in the caller
› 
~/code/parser
anthropic/claude-opus-5 · ▓▓▓░░░░░ 41% ctx · cache 96% · 1.2M tokens · 48 tok/s
```

The running line shows what alfa is doing and for how long; its mark stands still and turns
yellow while a retry waits. Thinking shows as a two-row tail that is not kept; a
`∴ thought 8.2s` receipt stays for blocks over a second. Settings → Thinking display
switches to the full thinking in the transcript, or off; Settings → Animation stops the
mark and the clock.

The pinned rows show the plan's progress (one row, not the checklist), every subagent not
yet closed (running, queued, or suspended: finished, and a message from the main agent wakes
it with its memory) and background commands still running. `/agents <id> kill` stops one and
`/agents kill` all of them; they keep their conversation, and the main agent can wake them.
The footer shows how full the context is, how much of the prompts came from the provider's
cache (`—` when unknown), the tokens this session has spent, subagents included, and the
latest output speed (`~` while estimating). At launch the empty input box shows a tip.

When a background command ends, alfa hears of it. If nothing was said since it was started,
alfa goes on with the result at once. Otherwise the news waits a few seconds and goes along
with your next message if you are writing one.

Consecutive tools:
```text
· read src/config.ts
· grep parseConfig
· bash bun test
Tests passed.
›
```

A change to a file:
```text
edit src/config.ts +1 -1
- if (!value) return fallback
+ if (value == null) return fallback
›
```

Approval:
```text
  ● write ../neighbor/config.ts
──────────────────────────────────────────────────────────────
  ⚠ Approve · write outside the workspace

    /private/work/neighbor/config.ts
    outside the workspace; this opens only this file

  Proceed?
  ❯ 1. allow once (y)
    2. allow for this session · /private/work/neighbor/config.ts (s)
    3. always allow · /private/work/neighbor/config.ts (a)
    4. reject (esc)

  ⏎ select · ↑↓ move · d details · esc reject
```
Once answered, the card goes and a receipt stays under the tool line:
`✓ write outside the workspace · allow once · /detail <callID>`.

A question (the `ask` tool):
```text
  ● ask Which database should the new service use? (+1)
──────────────────────────────────────────────────────────────
  1/2 ? Which database should the new service use?

  ❯ 1. Postgres
       already in the stack
    2. SQLite
       zero ops, no concurrent writers
    3. something else…

  ⏎ select · ↑↓ / 1-2 move · or just type · esc dismiss
```
Typing anything moves to the last row and answers in your own words; ← goes back to the
previous question with its answer still there. Multiple choice ticks `[✓]` with ⏎ or
space and submits from a Done row. The answers stay under the call:
```text
    ↳ SQLite · typecheck, lint  10.2s
    · Which database should the new service use? → SQLite
    · Which checks should run before commit? → typecheck, lint
```

A plan (`plan` mode) is written into the transcript and stays there; under it stands a question:
```text
  ● plan

    1. Read the flag in src/cli.ts
    2. Pass it on to the parser

  ? Start with this plan?

  ❯ 1. Start the work
    2. Keep planning
       Stops here; say what you want next.
    3. Say what should change…
```
What is typed there goes to the model, which stays in `plan` and comes back with another one.

Slash commands:
```text
▌ /think off

  ⎿ extended thinking: off
    remembered — /think switches it
```
The command is echoed as typed and what it prints hangs under the elbow, so it can't be
mistaken for the model's answer — including a setting flipped mid-turn.

Parallel agents:
```text
· task parser investigation
· task serializer investigation
Subagent serializer:
· edit src/serializer.ts +1 -1
- oldValue
+ newValue
› /agents
parser · running · parser investigation
serializer · finished · serializer investigation
› /agents serializer
```

Narrow terminal:
```text
edit src/config.ts +1 -1
- if (!value) return fallback
+ if (value == null) retur
n fallback
› 次のテストも確認してください
```

When the window changes its size, the last rows are drawn again; the scrollback is left alone.
Ctrl-L draws them again by hand.

## Going back

`/rewind` lists the messages you typed, newest first. After picking one it prints which
files would be put back or removed, then asks what should go back: files and
conversation, files only, or conversation only. The message returns to the input box.

`write`, `edit` and `apply_patch` leave copies of what they change in the data directory,
with or without git; a subagent's changes belong to the message that sent it out. Changes
made by shell commands are not covered, and the list says so. A file something else has
changed since is listed as left alone, with a choice of its own to overwrite it.

Copies stay for 30 days, up to 100 MB per session and 500 MB together. Files over 10 MB
are not copied. Without a keyboard: `/rewind`, `/rewind 2`, `/rewind 2 files`
(`conversation`, `both`; add `force` to overwrite).

`/<skill-name> what to work on` runs one of your skills, also with `-p`. Your own and the
project's skills are offered behind the commands when you type `/`.

## Settings and appearance

`/settings` opens a searchable list with current values. Use arrows to select,
Enter to open, and Esc to return one level. Changes keep the settings list open.
`/model` opens model candidates directly; provider connections and credentials
are managed from Settings → Providers & keys.

The list covers model, providers, theme, tool output, thinking, permissions,
external directory grants, project trust, interface/reply language, checks,
subagent concurrency and compaction. Paths and credentials use text entry;
ordinary settings use choices. Opening a menu does not execute a check or
change a setting.

Themes: `terminal` preserves terminal colors; `dark` and `light` add semantic
colors and message backgrounds. Select the one matching your terminal background.
Theme changes affect the current menu and new output; native scrollback keeps
its original colors. Theme and tool-output preferences survive restart.

Bash results show the last six output lines in compact mode. Truncation includes
`/detail <callID>`; detail preserves multiline input/output and edit diffs.
Expanded mode prints full output. Nonzero exits and HTTP errors are marked as
failures even when the tool call itself completed normally.

The look owes much to [Pi](https://github.com/badlogic/pi-mono).

Three settings that are easy to miss, as they are written in `config.json`:

| Key | |
| --- | --- |
| `providers.<id>.keyHeader` | the header that carries the key, for a gateway that expects neither the protocol's own nor `Authorization` |
| `autoOutsideReads` | `true`: auto reads files outside the workspace without asking the first time. Answering "always" to that question sets it |
| `autoCompact` | `false`: nothing is compacted until you run `/compact`; you are told when the window fills up. Same as `/compact auto off` |

## Runtime and SSH

Ask alfa what it may do right now, and it looks: which mode holds, whether the sandbox is on,
which folders are open to it.

For a host in your SSH configuration (not on Windows yet), ask “inspect pc1, then test the connection with true”.
alfa uses your own OpenSSH with its configuration, keys and agent. The first connection to
each host asks: Enter or y for one call, s for every call to that host in this conversation,
subagents included. In `auto` the silent check decides instead, and in `bypass` nothing does.
`/ssh` lists what you allowed; `/ssh revoke HOST|all` takes it back and stops running calls.
Host keys are checked strictly, and there is no interactive terminal on the other side.

Settings → OS sandbox (experimental) keeps shell commands inside the workspace, in every
permission mode. It is off by default, because not every system supports it. Switching it
stops running commands and subagents first. Approvals and the rules for the file tools are
separate from it. On macOS `ps` and `top` don't run in it.

Settings → Model window edits the current model's context and maximum output
limits in tokens. Empty input keeps the current value. A change holds at once and after a
restart. A local server is asked for the window it runs with, and a larger
number here is not used. If it doesn't say, 32K tokens are assumed and a line below the banner
says so; the names of known hosted models keep their full window. Below 16K setup and
`/model` don't take a model. A start with one still opens, so that another can be chosen.

`/permission auto` is alfa's autonomous mode, and the one a session starts in
unless `--permission` or a previously saved choice says otherwise. Reads and edits in
the workspace run directly; every other gated operation gets one short review by the
current model, or by the one chosen in Settings → Auto classifier, which blocks major
risks. A failed or timed-out review also blocks; after two failures in a row, or several
blocks, the next call is put to you. `classifier.timeout` in `config.json` is the limit in
seconds: 20 by default, 60 for a small local model. Your own rules and the sandbox setting
hold in auto as well.

`/trust` is a different setting: it decides whether the project's own
instruction files may influence the model, not how tools are approved.

## Approval cards and permission modes

Approvals stay in a fixed card above the draft. The card shows
the operation, one line that says why it asks ("uses the network: curl") and the choices; background output
scrolls above it. ↑/↓ move between the choices and ⏎ takes the one under the cursor —
it starts on allow once, so ⏎ alone still allows once; digits and y/s/a/n pick directly.
Press d for full details, where ↑/↓ scroll (PgUp/PgDn scroll anywhere). Esc rejects. If you
were typing when the card came, your keys still go into the draft until Tab selects the card,
and Enter does not send it meanwhile.

"Session" and "always" show exactly the rules they store. For a command that is the command
as it stands: with another word in it, it asks again. Only a few everyday ones are stored with
whatever follows them: `npm test` and `npm run <name>` (also with `pnpm`, `yarn` and `bun`),
`pytest`, `go test`, `cargo test`, `build`, `check` and `clippy`, `git add`, `git commit` and
`make <target>`, but no name with deploy, publish or release in it. There too it asks again for
an option that runs another program, for a path outside the workspace, for an option in front
of the `--` of npm, and for a second target of make.

Neither is offered for `git push`, publishing (`npm publish`, `docker push`,
`gh release create` and their like), throwing uncommitted work away (`git reset --hard`,
`git checkout .`, `git clean -f`, `git stash clear`), `terraform apply`, `kubectl apply` and
`delete`, `helm upgrade` and their like, for redirects, `$(…)`, loops, conditions and groups, in
a folder outside the workspace, and where the line names a protected file or one with secrets,
or would show one.
What is stored counts for a command that stands by itself or in a row.

A command that only looks runs without a question if it is plain: `git status`, `rg name src`,
`ls | head`. With loops, variables, substitutions, or options alfa doesn't know, it asks, and
so does every program that can run others, such as `npm`, `find -exec` or `awk`. The plain
ones get no keys from your environment.

Shift-Tab goes through confirm, default, acceptEdits, plan and auto. The choice is kept
for the next start, except `plan` and `bypass`. A switch ends nothing that runs, neither
the turn nor a background command: the next call goes by the new mode, and a line names
what goes on. When the terminal is closed, background commands end with alfa.

| Mode | Runs by itself | Asks |
| --- | --- | --- |
| `confirm` | nothing but questions to you | every gated call, reads included |
| `default` | reading, searching and commands that only look | edits, all other commands, network, MCP |
| `acceptEdits` | like `default`, and edits in the workspace, `mkdir`, `touch`, `cp` and `mv` there included | all other commands, network, MCP, edits of protected files |
| `plan` | only what changes nothing | the finished plan; approving it ends plan mode |
| `auto` | reads and edits in the workspace; the rest after a silent check | after repeated blocks or failed checks, and before the first read outside the workspace |
| `bypass` | everything your rules allow | what your rules say asks |

Up to 0.19 `default` let edits through, which is `acceptEdits` now. A mode saved by an
older version is renamed at the first start, and alfa says so. `"permissionModes": 2` in
`config.json` is the sign that `"permission": "default"` is meant as in this table: write
both when you write the file by hand. Without the sign `-p` and hosts start in
`acceptEdits` and print a line about it on stderr.

`bypass` is reached with `--permission bypass`, `/permission bypass` or from a host
program, never with Shift-Tab, and lasts for that session. `/settings` → Permissions can
start with it every time, after a warning. It stands in red in the banner and the status
line. `--permission dontAsk` is `default` with a refusal in place of each question. A run
where nobody can answer refuses what its mode would ask as well.

Another alfa session on this computer can send this one a message. If that session may do less
than this one, in a lower mode, in `plan` or with `dontAsk`, alfa shows you the message and
does nothing because of it until you write.

`plan` runs no tool of an MCP server or an extension, also where a rule allows it: alfa can't tell
what such a tool changes.

Protected files are those that other programs run or trust: `.git`, CI workflows,
`.alfa`, `.husky`, shell start files and similar. Reading a file that may hold secrets
asks too.

### Commands that only look

A command line runs by itself in `default`, `acceptEdits`, `plan` and `auto` only when it
is plain in every part:

- simple commands joined by `|`, `&&`, `||`, `;` or a new line. Of redirects only `2>&1` and
  those to and from `/dev/null` are plain;
- words without expansions, except `$?`, `$HOME` and `$PWD`, and `*` or `?` in the name of a
  file that can't be one with secrets;
- one of these programs, with options alfa knows: `ls`, `cat`, `head`, `tail`, `wc`, `nl`,
  `sort`, `uniq`, `cut`, `tr`, `column`, `diff`, `cmp`, `comm`, `grep`, `rg`, `find` with
  tests of names, sizes and times, `sed -n '10,20p'`, `jq` with a path, `tree`, `file`, `stat`,
  `du`, `df`, `which`, `date`, `ps aux`, checksums, `echo`, `test -f` and a few alike, the
  version of node, bun, deno, python, rustc and cargo unless a version manager answers for
  them, and `cd` into a folder of the workspace as the first step;
- `git status`, `log`, `diff`, `show`, `blame`, `ls-files`, `rev-parse` and `branch` with
  options that only look, formats and sort orders of everyday fields included.

A line that would show a file which may hold secrets, or one that a `Read` rule is about, is not
plain, also where it only searches the folder or git prints a patch of the file. Names, sizes
and times, as from `ls`, `stat` and `find`, are plain. In `.git`, `node_modules` and
`site-packages` a search from above looks only for rules that name a place in there, such as
`Read(node_modules/x/**)`, not for secrets and not for `Read(.env)` or `Read(**/*.pem)`. A file
outside the workspace is asked about by itself, as with the file tools.

Next to a command that isn't plain but approved, as in `npm test && git status`, the plain ones
still run by themselves. Behind it wildcards, searches and patches from git ask each time, because
it may have changed the files, and so does git where the repository has submodules or names a
program.

Everything else goes the way of the mode: loops, conditions, variables, `$(…)`, comments,
`xargs`, `awk`, `find -exec`, an option nobody has listed. That is most often harmless, and
it is meant this way: a list that tried to tell the harmless ones apart was wrong several
times. Where nobody can answer, the model reads what stood in the way and which plain
command or tool does the same.

Such a line gets a small environment without your keys, and git looks without your own git
settings. Git is not plain in a linked worktree, in a repository inside the workspace, with
a split index, and where the repository's config names a program, as `git lfs install
--local` does, or has a setting alfa doesn't know: there it asks, and the first message to the
model has no list of changed files.

alfa starts git, ripgrep and bubblewrap only from outside the workspace, also if a folder of
the project comes first in your `PATH`.

`mkdir`, `touch`, `cp` and `mv` with plain names inside the workspace count as edits.

### Your own rules

They are `permissions` in `config.json`:

```json
{ "permissions": {
    "allow": ["Bash(npm test)", "WebFetch(domain:docs.example.com)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)", "Bash(docker *)", "mcp__github__delete_*"]
} }
```

Deny is stronger than ask, and ask is stronger than allow. The rules hold in every mode, and
`/permission` lists them.

In a shell line a rule is matched on the plain text, as a guardrail for what alfa does in the
ordinary way. A program can open any file and start any other without its line showing it: the
border against that is the sandbox and the rights of your account.

**Commands.** A `Bash` rule is compared with each command of a line, one by one.

- Covered are commands joined by `&&`, `||`, `;`, `|` or a new line, those in loops,
  conditions, groups and `$(…)`, and the text behind `sh -c`, `bash -c`, `zsh -c` and `eval`.
  Where alfa can't follow the syntax, it goes on with the next command of the line.
- For a deny or an ask `sudo`, `env`, `nohup`, `nice`, `timeout`, `time`, `stdbuf`, `command`,
  `exec`, `xargs` with their options and variables set in front (`CI=1 …`) are skipped. Quotes,
  extra blanks and the folder of the program make no difference: `/usr/bin/git` is `git`.
- `*` stands for anything. `Bash(git push)` in a deny or ask is `Bash(git push *)`, and
  `Bash(npm run deploy:*)` is `npm run deploy` and whatever begins with it behind a blank or a
  colon. An allow is what it says: `Bash(npm test)` is no yes to `npm test -- x` or
  `sudo npm test`. Only `timeout 60` and settings such as `CI=1` may stand in front.
- Another way to say it is another command: `git -C x push`, `npx vercel`, `find -exec rm`. To
  keep a program from being used, deny all of it: `Bash(docker *)`.
- Where a variable or `$(…)` stands in place of the program's name, as in `$TOOL push`, alfa
  asks if you have a deny or ask rule about commands, and refuses it where nobody can answer.
  Elsewhere in a line they change nothing.
- An allow is for the command alone. Every other command in the line has to be allowed or
  only look, a file it writes with `>` is an edit, and a file outside the workspace that another
  command shows is asked about. It doesn't count in a loop, a condition or a group.

**Files.** `Read` and `Edit` hold in full for alfa's own tools, for `@`, and for the
instructions, skills and notes that alfa loads by itself; a link counts under its own name and as
the file it leads to, for an allow only as that file.
`grep` and `glob` leave out the files of a deny or ask and say so. In a shell line they cover

- redirections: `< x`, `> x`, `>> x`;
- for `Read` the files named behind `cat`, `head`, `tail`, `less`, `more`, `nl`, `tac`, `wc`,
  `grep`, `egrep`, `fgrep`, `rg`, `sed`, `awk`, `sort`, `uniq`, `cut`, `diff`, `cmp`, `xxd`, `od`,
  `strings`, `base64`, `bat`, `jq`, `source` and `.`, and what `cp`, `mv` and `ln` start from;
- for `Edit` those behind `rm`, `mv`, `cp`, `ln`, `tee`, `touch`, `truncate`, `chmod`, `chown`,
  `install`, `dd of=`, `sed -i` and `perl -i`.

Not covered are archives, formatters, compilers, scripts, `find`, git, and the files in a
folder that a command goes through. A `*` in a name counts if it could stand for the file.

`//` starts an absolute path, `~/` is the home directory, other paths belong to the workspace,
with the patterns of .gitignore. `secrets/**` is about the folder `secrets` as well, and
`app/[id]/page.tsx` about the folder of that name. On Windows `//c/Users/**`, `C:/Users/**` and
`C:\Users\**` are on drive C, `//**` is on any drive, and `//Users/**` on the current one.

**Sites.** `WebFetch(domain:…)` is one host, `*.example.com` those below it. A redirect to a site
is checked like the site. Commands have rules of their own, such as `Bash(curl *)`.

A rule that can't be read stops the start, and so does a deny or ask that names a tool there
isn't or that could never apply: `Bash(a && b)`, `Edit(src/{a,b})`, `Read(/etc/passwd)` for
`//etc/passwd`, `Read(.env, id_rsa)`. The message says how to write it. `?` stands for a comma
or a bracket that belongs to a name. Rules in a `.alfa/config.json` of the project don't apply,
because alfa has no settings of a project, and the start says so.

`confirm` offers no "session" and no "always", because it asks again even for what a rule
allows. Only an SSH host can be allowed for the session.

In `auto` nothing is said about what passed. A call that is blocked shows with its reason;
alfa reads the same reason and tries something safer, or asks you.

## On Windows

Commands run in the bash of [Git for Windows](https://gitforwindows.org), which alfa finds by its
usual folders and by the `git` on your `PATH`; `ALFA_SHELL` names another one. Without a bash they
run in PowerShell or cmd. alfa can't read those lines, so it asks about every command, and `plan`
and `-p` run none.

- Paths such as `C:/repo/a.ts` and `/c/repo/a.ts` are the same file for a rule. A folder of another
  computer (`//server/share`) is asked about before anything looks at it, because Windows signs in
  to that computer with your account.
- Stopping a command ends the shell and what it runs directly. A program that was started through
  a pipe or an npm script may go on, and then alfa says so. Look at the port or the Task Manager.
- Of a pipe only the last exit code is reported.
- Output that is not UTF-8, as many programs write it in Chinese and Japanese Windows, comes out
  garbled. For Python `PYTHONUTF8=1` in front of the command helps.
- Python and shell files are not checked for syntax errors after an edit.
- There is no sandbox and no ssh tool. Inside WSL both work, as on Linux.
- An MCP server that starts with `npx` or another `.cmd` can't have `&`, `%`, `^`, `|`, `<`, `>` or
  `"` in its arguments. Put such a value into `env`, or start `node` with the server's script.

## Prompt cache

Providers and local servers keep what they have read of a prompt and charge or compute less
for it the next time. `/cache-hit` shows how much of the recent requests came from there, by
model and effort: what was read from the cache, and what could have been at most. `—` means
that the provider doesn't say, `~` that the number is an estimate.

`/debugger` → Cache has every request of this run, the latest 500: which part of the prompt
was the same as before, and where it began to differ. That is a hint and no proof of why the
provider missed. Nothing in there makes a request, and prompts and keys are not kept.
`--report <file>` writes the figures of a run when it ends.
