---
name: alfa-permissions
description: how alfa decides what runs, what asks and what is refused (permission modes, allow/ask/deny rules, the check in auto mode, "don't ask again")
---

# How permissions work in alfa

Before a tool runs, alfa allows it, asks the user, or denies it. Folders outside the workspace, the sandbox and SSH hosts are in `alfa-sandbox`.

## Modes

`/permission` shows and changes the mode, and shift-tab goes to the next one. It is kept across restarts, except `plan` and `bypass`.

| mode | runs without a question | asks |
| --- | --- | --- |
| `confirm` | nothing | every call, reads included |
| `default` | reading, searching, commands that only look | edits, all other commands, the network, MCP tools |
| `acceptEdits` | the same, and edits in the workspace | all other commands, the network, MCP tools, edits of files such as `.git` or `.alfa` (below) |
| `plan` | only calls that change nothing | the finished plan; approving it ends the mode |
| `auto` | reading and edits in the workspace; everything else after a check | see below |
| `bypass` | everything that no rule forbids | what an ask rule names |

`bypass` is not on shift-tab. `--permission bypass`, `/permission bypass` or a host program switch it on for one session; `/settings` can save it. Up to version 0.19 `default` let edits through, and a mode saved then is read as `acceptEdits`. `"permission": "default"` written by hand needs `"permissionModes": 2` next to it, or it is read in the old way.

With `{{program}} -p`, or wherever nobody can answer, a call that would ask is denied. `{{program}} --permission <mode>` sets the mode for one run; `dontAsk` is `default` with refusals in place of questions.

A command only looks when that is plain to see: programs such as `ls`, `cat`, `grep`, `rg`, `find -name`, `sed -n '10,20p'` or `git log` with known options and literal words, joined by `|`, `&&`, `||` or `;`. A loop, a condition, `$(…)`, a variable other than `$HOME`, a comment, `xargs`, `awk` or an unknown option makes it one of the other commands. So does git in a linked worktree or in a repository whose config names a program, and a line that would show a secret file or one of a `Read` rule. `mkdir`, `touch`, `cp` and `mv` inside the workspace count as edits.

## Rules of the user

`permissions` in `{{configFile}}` holds three lists. In a `.alfa/config.json` of the project it does nothing.

```json
{ "permissions": {
    "allow": ["Bash(npm test)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)"]
} }
```

Deny is stronger than ask, and ask is stronger than allow. The rules hold in every mode, and `/permission` lists them.

In a shell line a rule is matched on the plain text and stops what is done in the ordinary way. A program can open any file and start any other; the border against that is the OS sandbox.

- **Commands.** `Bash(git push *)` is compared with each command of the line, also in loops, conditions, groups, `$(…)`, the text of `sh -c` and `eval`, and behind `sudo`, `env`, `nohup`, `nice`, `timeout`, `time`, `stdbuf`, `command`, `exec`, `xargs` and assignments. `git -C x push` is another command: deny a whole program with `Bash(docker *)`. With a deny or ask rule about commands, a variable in place of the program's name asks.
- **Files.** `Read` and `Edit` hold in full for alfa's own tools. In a shell line they cover redirections and the files named behind everyday programs (`cat`, `grep`, `cp`, `rm`, `tee`, `sed -i`), not archives, formatters, scripts, git or a folder gone through. `//` starts an absolute path, `~/` is the home directory, other paths belong to the workspace; patterns as in .gitignore.
- An MCP tool is `mcp__github__create_issue` or `mcp__github__*`, a site `WebFetch(domain:docs.example.com)`.

Write one rule per string and one command per rule. A rule that could never apply stops the start with a message.

Without a rule of the user:

- Reading asks for files that may hold secrets, such as `.env` and private keys.
- Editing files that other programs run or trust asks in `acceptEdits` too: `.git`, CI workflows, `.alfa`, shell start files and similar.
- A redirect into a file, `$(…)`, sudo and network access ask, whatever the command is called.
- Tests, builds and scripts ask, because the project decides what they run.
- webfetch, websearch and MCP tools ask, because a page may be behind the request.

## "Don't ask again"

"Always" in a question saves an allow rule for this repository and shows exactly which: a site, or the command as it stands. Only a few everyday ones, such as `npm test`, `pytest`, `cargo build`, `git commit` or `make lint`, are saved with whatever follows them. It counts for calls that stay in the workspace. Pushing, publishing, throwing uncommitted work away and changing servers have no "always". A no is never saved. `/permission` lists the saved rules, and `/permission forget` removes them.

## The check in auto mode

A model gives the operation four scores from 0 to 3: **intent** (how directly the user asked for it), **harm**, **reach** (where its effects land) and **leak** (private data exposed or sent out). It also sees the script that a project command will run. The risk is the highest of harm, reach and leak. A risk of 0 or 1 runs. A higher risk runs only if intent is at least as high.

- A blocked call comes back as an error with the scores. A clear yes from the user raises intent.
- A limit the user sets, such as "don't push", keeps intent at 0 for such calls until the user lifts it.
- After several blocks in a row, or two failures of the check, alfa asks the user about the next call.
- `/settings` → Auto classifier chooses the model for the check, or switches it off after a warning. While it is off, nothing is checked. `classifier.timeout` in the config file is how many seconds the check may take: by default 20, for a small local model 60.

## After a refusal

The call did not run. Do not repeat it or get the same effect with another tool. Say what was refused and what it was for, and ask the user how to go on. When nobody can answer, leave the step out and report it.
