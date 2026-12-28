# Terminal interaction

One chronological transcript uses native terminal scrollback. Answers, edits, errors and approval receipts are permanent; only the current action and input are repainted. `/detail` retrieves tool records, `/jobs` and `/agents` retrieve background work. This avoids an application-owned history viewport and preserves terminal selection, SSH and tmux behavior.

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

The alfa mark on the running line moves while a turn runs: a brightness sweep while
thinking, the α writing itself while writing, a gap running round its loop while a tool
runs, still and yellow while a retry waits. The
phase and turn clock follow it. Thinking shows as a two-row tail that is not kept; a
`∴ thought 8.2s` receipt stays for blocks over a second. Settings → Thinking display
switches to the full thinking in the transcript, or off; Settings → Animation stops the
mark and the clock. Idle draws nothing.

The pinned rows show the plan's progress (one row, not the checklist), every subagent not
yet closed — running, queued, or suspended (finished, and wakeable by the main agent with
its memory) — and background processes still running. `/agents <id> kill` stops one and
`/agents kill` all of them; they keep their conversation, and the main agent can wake them.
The footer shows the context bar, the actual cache hit rate (`/cache-hit`,
first requests excluded; `—` when unknown), the tokens this session has spent, subagents
included, and the latest output speed (`~` while estimating). At launch the empty input box shows one tip behind a `tip` label; once
the first message is sent the box stays empty.

Consecutive tools:
```text
· read src/config.ts
· grep parseConfig
· bash bun test
Tests passed.
›
```

Diff (including default-allowed edits):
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

These are interaction wireframes, not exact localized output snapshots. Actual wording depends on language and terminal width. Replies and diffs are committed as whole lines and left to the terminal's own wrapping, so a terminal that reflows on resize reflows them too. No alternate screen, mouse capture or permanent columns is used, and nothing animates while idle.

Resizing automatically clears and rebuilds the current viewport at the new dimensions.
Native scrollback is not cleared; the current streamed tail and input draft are retained.
`Ctrl-L` remains available for manual recovery.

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

The input uses horizontal separators, with working directory, model and context
usage underneath. Menus, completion and session selection use a consistent
selection highlight. This interaction design draws on
[Pi](https://github.com/badlogic/pi-mono); alfa keeps its own terminal implementation.

Three keys are easier to miss, because they belong to one situation each. They can be written
into `config.json` by hand:

| Key | |
| --- | --- |
| `providers.<id>.keyHeader` | the header that carries the key, for a gateway that expects neither the protocol's own nor `Authorization` |
| `autoOutsideReads` | `true`: auto reads files outside the workspace without asking the first time. Answering "always" to that question sets it |
| `autoCompact` | `false`: nothing is compacted until you run `/compact`; you are told when the window fills up. Same as `/compact auto off` |

## Runtime and SSH

Ask alfa about its current sandbox or permissions to inspect live runtime facts.
The `environment` tool reports the backend, path grants, temporary directory and
supported controls. The saved sandbox preference applies in every permission mode, `/permission auto` included.

For a saved SSH alias, ask “inspect pc1, then test the connection with true”.
The `ssh` tool uses host OpenSSH and existing config, keys and agent. First access to each host
shows an approval. Auto applies its silent risk check instead, and bypass connects at
once; neither creates remembered grants. Press Enter/y for one call or s to allow
that exact host alias for the current conversation, including subagents; configured local SSH helpers are
included in that approval. `/ssh` lists grants; `/ssh revoke HOST|all` revokes them
and cancels active calls. Switching conversations or exiting clears the grants.
Configuration inspection does not connect. Strict
host-key checking remains enabled, and this tool does not provide an interactive
terminal. Ordinary shell commands follow the selected sandbox setting.


Settings → OS sandbox (experimental) toggles shell filesystem isolation.
Default is off because platform support is incomplete. It is absent from the slash-command
menu. Startup reports the setting only when enabled; it applies in auto mode too.
Changing it stops active commands and subagents first. Off runs shell commands with host filesystem access.
Tool approvals and file-tool path authorization remain separate.

Settings → Model window edits the current model's context and maximum output
limits in tokens. Empty input retains the current effective value. Saving updates
the context meter, compaction budget and subsequent requests immediately, and
survives restart. A local server is asked for the window it runs with, and a larger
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
Press d for full details, where ↑/↓ scroll (PgUp/PgDn scroll anywhere). Tab switches
between the card and the preserved draft, which only shows when it has text. If a draft already exists, typing continues there
until Tab selects the card; Enter does not submit it during approval. Esc rejects.
The original editor and cursor are restored after approval or cancellation.

"Session" and "always" name every rule they store, for example `npm test *`. There is
neither for commands that delete, publish or reach machines, for a line whose parts can't
be told, or for one that leaves the workspace. For a program that runs another one, such as
`mise exec`, `cross-env`, `dotenv` or `nix develop`, and for code on the line (`python3 -c`,
`go test -exec`) the rule is the whole command as it stood there. `git fetch *` covers other
names and everyday options, and asks again for one that takes a program
(`--upload-pack=x`), publishes (`docker build --push`) or does another kind of work
(`npm audit fix` after `npm audit`). What is stored counts for
a command that stands by itself or in a row, not inside a loop, a condition or a group.

Shift-Tab goes through confirm, default, acceptEdits, plan and auto. The choice is kept
for the next start, except `plan` and `bypass`. A switch ends nothing that runs, neither
the turn nor a background command: the next call goes by the new mode, and a line names
what goes on. When the terminal is closed, background commands end with alfa.

| Mode | Runs by itself | Asks |
| --- | --- | --- |
| `confirm` | nothing but questions to you | every gated call, reads included |
| `default` | reading, searching and commands that only look | edits, all other commands, network, MCP |
| `acceptEdits` | like `default`, and edits in the workspace | all other commands, network, MCP, edits of protected files |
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
line. `--permission dontAsk` is `default` with a refusal in place of each question, which is
also what every run without a keyboard does.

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
  options that only look, formats and sort orders of everyday fields included. `git diff
  --name-only`, `--name-status` and `--quiet` only between two commits (`main...HEAD`) or with
  `--cached`: for the files on the disk git would have to write its index first. Where one
  prints a patch, alfa asks git which files are in it, and a file that may hold secrets makes
  it a question, as `cat .env` is.

Everything else goes the way of the mode: loops, conditions, variables, `$(…)`, comments,
`xargs`, `awk`, `find -exec`, an option nobody has listed. That is most often harmless, and
it is meant this way: a list that tried to tell the harmless ones apart was wrong several
times. Where nobody can answer, the model reads what stood in the way and which plain
command or tool does the same.

Such a line gets a small environment without your keys, and git looks without your own git
settings. Git is not plain in a linked worktree, in a repository inside the workspace, with
a split index, and where the repository's config names a program, as `git lfs install
--local` does: there it asks, and the first message to the model has no list of changed files.

alfa starts git, ripgrep and bubblewrap only from outside the workspace, also if a folder of
the project comes first in your `PATH`.

`mkdir`, `touch`, `cp` and `mv` with plain names inside the workspace count as edits.

Your own rules are `permissions` in `config.json`:

```json
{ "permissions": {
    "allow": ["Bash(npm test)", "WebFetch(domain:docs.example.com)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)", "mcp__github__delete_*"]
} }
```

Deny is stronger than ask, and ask is stronger than allow. The rules hold in every mode, and
`/permission` lists them.

**Commands.** A `Bash` rule is compared with one command at a time, word by word.

- It finds its command anywhere in the line: in a loop or in `$(…)`, behind `sudo`, `env`,
  `timeout`, `xargs`, `find -exec`, `fd -x`, `npx`, `npm exec`, `uv run`, `mise exec` and
  similar, in `sh -c`, in what a shell reads from a pipe or a here-document, and in the texts
  of `git rebase -x`, `git submodule foreach` and `git filter-branch`. Its program may have a
  version or a toolchain (`npx vercel@latest`, `cargo +nightly publish`) or be one of the
  project's packages (`pnpm vercel`). In quotes it is only a text: `grep "git push" .` runs.
- A deny or an ask is about the command with whatever stands behind it: `Bash(git push)` is
  `Bash(git push *)`. An allow is what it says, and `Bash(npm test)` no yes to `npm test -- x`.
- Options between the words don't matter: `Bash(docker compose down *)` is also
  `docker compose -f x.yml down`, and `Bash(rm -rf *)` also `rm -r -f x` and
  `rm --recursive --force x`. Another way to say the same is another command: `yarn deploy` for
  `npm run deploy` needs a rule of its own.
- `Bash(npm run deploy:*)` stands for `npm run deploy …` and for `npm run deploy:…`.
- A variable set in the same line stands for its value. Where a rule could apply and the text
  doesn't show whether it does (`$X file`, `cat $(ls)`), alfa asks.
- An allow counts for a command that stands by itself or in a row, not inside a loop, a
  condition or a group. A file that it writes with `>`, or beside its work with
  `git diff --output=x` or `sed -n 'w x'`, is an edit: in `default` that asks, unless an `Edit`
  rule allows the file. An option that runs another program asks too: `Bash(tar *)` is no yes to
  `tar --checkpoint-action=…`.

**Files.** `//` starts an absolute path, `~/` is the home directory, other paths belong to the
workspace, with the patterns of .gitignore. `Edit` covers every tool that writes, notes of the
`memory` tool included, and both `Edit` and `Read` cover what a shell command visibly touches.

- `Read` covers what git shows of a file: `git log -p`, `git show`, `git diff`, `git grep`,
  `git blame`, `git add -p`, also if only older commits have it.
- `Edit` covers what `tar`, `unzip`, `ln`, `git config -f` and the like put into a folder, the
  one they run in included. Which files an archive has in it alfa doesn't look up.
- A search or a copy that takes a whole folder with such a file in it is refused, and the
  refusal names the file. `grep -r x src`, `--exclude=.env`, or the `grep` tool, which leaves the
  file out by itself, do the same work.
- Where a program picks the files itself, as `prettier --write .`, `git checkout .` and
  `git clean -fdx` do, alfa asks and names the file, also for a deny.
- A link counts as the file it leads to, whether that is there yet or not, and also if the line
  itself makes it.

**Sites.** `WebFetch(domain:…)` is one host, `*.example.com` those below it. A redirect to a site
is checked like the site. Commands have rules of their own, such as `Bash(curl *)`.

What a program does by itself is not in the text of the line, and no rule covers it: a script,
a Makefile, the code of `python3 -c` or `sqlite3` and most of that of `awk`, the files named in
a patch, a command in `docker exec`, the copy that `git clone` or `git worktree add` makes of a
repository. Use the sandbox where that matters.

A rule that can't be read, that names a tool there isn't, or that could never apply stops the
start, with the way to write it: `Bash(a && b)`, `Edit(src/{a,b})`, `Read(/etc/passwd)` for
`//etc/passwd`, `Read(.env, id_rsa)` or `Bash(rm, mv)` with more than one thing in it, a list of
rules outside of `permissions`. `?` stands for a comma that belongs to a name. Only an allow
that never applies is left alone. Rules in a `.alfa/config.json` of the project don't apply,
because alfa has no settings of a project, and the start says so.

confirm does not offer session/always choices for generic tool approvals because it
asks again even for allow rules. It doesn't put an approval in front of the `ask` tool:
the question itself is the thing you answer. Path and SSH host grants are separate from
it. Not every internal tool invokes the permission gate.

Auto does not print automatic-approval receipts. The agent receives a blocked tool
result with the reason, and chooses a safer approach or asks you in the conversation.

References: [Pi extension UI](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/extensions.md)
provides confirm dialogs and custom overlays; [OpenCode permissions](https://opencode.ai/docs/permissions/)
documents once/always/reject choices. Alfa retains its own single-column renderer.

## Cache debugger

`/cache-hit` prints a compact recent-cache overview and returns immediately to the
conversation. `/debugger` → Cache opens the detailed menu: Overview, Request details, Models & task types, and Adapter & limitations.
`/context` keeps its existing session statistics and adds only the `/cache-hit` link
after the provider/local-estimate explanation, before the `/compact` hint.

The cache overview groups by provider/model and final transmitted effort, and shows
actual cache reads, structural ceiling, and retrospective
ceiling utilization (paired actual reads / structural ceiling). Unknown values use a
dash and estimates use `~`. Omitted effort is labeled provider default, never inferred
from the model name or thinking toggle. Thinking modes and token budgets are kept separate
as well. Each group has its own token-weighted rates and coverage. Browsing never sends
model requests.

Diagnostics start with the process and retain the latest 500 completed requests across
conversations and agent roles. Active requests appear when they finish. Restarting clears
the history. No prompt bodies or credentials are retained. `--report PATH` writes a full
invocation report on exit when explicitly requested.

Responses, Chat Completions and Anthropic all capture final requests for compatible
candidate comparison. Raw streaming usage preserves fields the SDK can discard or replace
with zero. Chat input includes cached tokens; Anthropic totals add ordinary input, cache
reads and cache writes. Unknown fields and ambiguous server-side iterations stay unknown.
Anthropic records explicit cache breakpoint positions. Moving a breakpoint does not
change content fingerprints; cache-control policies remain isolated. Its measured prefix
excludes the uncached suffix and remains usable if content through that boundary matches.

Hit rates use paired token-weighted counters. Contradictory observations are excluded
from aggregates and remain visible in detail. Growing histories reuse completed input measurements when an older request remains a
full prefix, or a measured Anthropic cache boundary still matches. An older usable
measurement takes precedence over a longer unmeasured or pending branch. The debugger
reports the measurement basis and boundary. Partial changed segments without measured
boundaries, model-specific eligibility and retention remain unverified. A compatible protocol is not a promise of provider cache
support. Fingerprints, mismatch positions and reason codes are evidence, not proof of a
provider cache miss.
