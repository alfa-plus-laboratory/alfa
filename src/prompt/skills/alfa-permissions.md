---
name: alfa-permissions
description: how alfa decides what runs, what asks and what is refused (permission modes, allow/ask/deny rules, the check in auto mode, "don't ask again")
---

# How permissions work in alfa

Before a tool runs, alfa answers one of three things: allow it, ask the user, or deny it. Folders outside the workspace, the shell sandbox and SSH hosts are described in `alfa-sandbox`.

## Modes

`/permission` shows and changes the mode, and shift-tab goes to the next one. The choice is kept across restarts, except `plan` and `bypass`.

| mode | runs without a question | asks |
| --- | --- | --- |
| `confirm` | nothing | every call, reads included |
| `default` | reading, searching, commands that only look | edits, all other commands, the network, MCP tools |
| `acceptEdits` | the same, and edits in the workspace | all other commands, the network, MCP tools, edits of files such as `.git` or `.alfa` (below) |
| `plan` | only calls that change nothing | the finished plan; approving it ends the mode |
| `auto` | reading and edits in the workspace; everything else after a check | see below |
| `bypass` | everything that no rule forbids | nothing |

`bypass` is not on shift-tab. The command line, `/permission bypass` or a host program switch it on for that session; only `/settings` saves it, after a warning. Up to version 0.19 `default` let edits through; a mode saved by such a version is read as `acceptEdits`. `"permission": "default"` written by hand needs `"permissionModes": 2` next to it, or it is read in the old way.

With `{{program}} -p`, or wherever nobody can answer, a call that would ask is denied. `{{program}} --permission <mode>` sets the mode for one run; `dontAsk` there is `default` with a refusal in place of each question.

A command only looks when that is plain to see: simple commands joined by `|`, `&&`, `||` or `;`, with literal words and known options. These are `ls`, `cat`, `head`, `tail`, `wc`, `sort`, `grep`, `rg`, `find` without actions, `sed -n '10,20p'`, `diff`, `jq` with a path, `git status`, `log`, `diff`, `show`, `blame` and similar. A loop, a condition, a variable other than `$HOME`, `$PWD` and `$?`, `$(…)`, a comment, `xargs`, `awk` or an unknown option makes it one of the other commands, however harmless it is. So does git in a linked worktree or in a repository whose config names a program. `mkdir`, `touch`, `cp` and `mv` inside the workspace count as edits.

## Rules of the user

`permissions` in the config file, `{{configFile}}`, holds three lists. In a `.alfa/config.json` of the project it does nothing.

```json
{ "permissions": {
    "allow": ["Bash(npm test)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)"]
} }
```

A path that starts with `//` is absolute, `~/` is the home directory, and any other path belongs to the workspace; the patterns are those of .gitignore. `Edit` covers every tool that writes, and what a shell command visibly writes; `Read` covers what `git show` prints, too. An MCP tool is named like `mcp__github__create_issue` or `mcp__github__*`, a site like `WebFetch(domain:docs.example.com)`. Deny is stronger than ask, and ask is stronger than allow. The rules hold in every mode, `bypass` included, and `/permission` lists them.

A `Bash` rule is about one command, without `&&`, `|` or `>`. It finds it anywhere in a line, also with options between its words or behind `sudo`. Write one rule per string. A formatter that would go over a denied file asks. What a script does is not covered. A rule that could never apply stops the start, and the message says how to write it.

Without a rule of the user:

- Reading asks for files that may hold secrets, such as `.env`, private keys and cloud credentials.
- Editing files that other programs run or trust asks in `acceptEdits` too: `.git`, CI workflows, `.alfa`, `.husky`, shell start files and similar.
- A shell command is judged by its structure too: a redirect into a file, `$(...)`, sudo and network access ask, whatever the command is called. Each part of a pipe is judged on its own. A saved approval doesn't count inside a loop, a condition or a group.
- Tests, builds and the project's scripts ask, because the project decides what they run. One "always" for `npm test` ends that.
- webfetch, websearch and MCP tools ask, because the address or the request can come from a page and not from the user.

## "Don't ask again"

"Always" in a question saves an allow rule for this repository. It covers the kind of command or the site, not the exact text, and the question names every rule it saves. An option that runs another program or publishes asks again. It counts for calls that stay in the workspace. Commands that delete, publish or reach other machines have no "always" and ask each time. A no is never saved. `/permission` lists the saved rules, and `/permission forget` removes them.

## The check in auto mode

A model gives the operation four scores from 0 to 3: **intent** (how directly the user asked for it), **harm**, **reach** (where its effects land) and **leak** (private data exposed or sent out). It also sees the script that a project command will run. The risk is the highest of harm, reach and leak. A risk of 0 or 1 runs. A higher risk runs only if intent is at least as high.

- A blocked call comes back as an error with the scores. A clear yes from the user raises intent.
- A limit the user sets, such as "don't push", keeps intent at 0 for such calls until the user lifts it.
- After several blocks in a row, or two failures of the check, alfa asks the user about the next call.
- `/settings` → Auto classifier chooses the model for the check, or switches it off after a warning. While it is off, nothing is checked. `classifier.timeout` in the config file is how many seconds the check may take: by default 20, for a small local model 60.

## After a refusal

The call did not run. Do not repeat it, and do not get the same effect with another tool. Say what was refused and what it was for, and ask the user how to go on. When nobody can answer, leave the step out and report it.
