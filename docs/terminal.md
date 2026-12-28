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

For a host in your SSH configuration, ask “inspect pc1, then test the connection with true”.
alfa uses your own OpenSSH with its configuration, keys and agent. The first connection to
each host asks: Enter or y for one call, s for every call to that host in this conversation,
subagents included. In `auto` the silent check decides instead, and in `bypass` nothing does.
`/ssh` lists what you allowed; `/ssh revoke HOST|all` takes it back and stops running calls.
Host keys are checked strictly, and there is no interactive terminal on the other side.

Settings → OS sandbox (experimental) keeps shell commands inside the workspace, in every
permission mode. It is off by default, because not every system supports it. Switching it
stops running commands and subagents first. Approvals and the rules for the file tools are
separate from it.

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

"Session" and "always" name every rule they store, for example `npm test *`. There is
neither for commands that delete, publish or reach machines, for a line whose parts can't
be told, or for one that leaves the workspace.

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
older version is renamed at the first start, and alfa says so.

`bypass` is reached with `--permission bypass`, `/permission bypass` or from a host
program, never with Shift-Tab, and lasts for that session. `/settings` → Permissions can
start with it every time, after a warning. It stands in red in the banner and the status
line. `--permission dontAsk` is `default` with a refusal in place of each question. A run
where nobody can answer refuses what its mode would ask as well.

Protected files are those that other programs run or trust: `.git`, CI workflows,
`.alfa`, `.husky`, shell start files and similar. Reading a file that may hold secrets
asks too.

Your own rules are `permissions` in `config.json`:

```json
{ "permissions": {
    "allow": ["Bash(npm test)", "WebFetch(domain:docs.example.com)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)", "mcp__github__delete_*"]
} }
```

Deny is stronger than ask, and ask is stronger than allow. `//` starts an absolute path, `~/`
is the home directory, other paths belong to the workspace, with the patterns of .gitignore.
`Edit` covers every tool that writes, and both `Edit` and `Read` cover what a shell command
visibly touches, also behind `sudo`, `env` or `sh -c`. What a program does by itself, or a
file whose name only another command knows, is not in the text. The rules hold in every mode;
`/permission` lists them. A rule that can't be read, or that names a tool there isn't, stops
the start.

`confirm` offers no "session" and no "always", because it asks again even for what a rule
allows.

In `auto` nothing is said about what passed. A call that is blocked shows with its reason;
alfa reads the same reason and tries something safer, or asks you.

## Prompt cache

Providers and local servers keep what they have read of a prompt and charge or compute less
for it the next time. `/cache-hit` shows how much of the recent requests came from there, by
model and effort: what was read from the cache, and what could have been at most. `—` means
that the provider doesn't say, `~` that the number is an estimate.

`/debugger` → Cache has every request of this run, the latest 500: which part of the prompt
was the same as before, and where it began to differ. That is a hint and no proof of why the
provider missed. Nothing in there makes a request, and prompts and keys are not kept.
`--report <file>` writes the figures of a run when it ends.
