# alfa

A coding agent for your terminal. It works with the model you choose, hosted or on your own machine: it reads the project, edits files, runs commands, and shows you every change.

[中文](README.zh.md) · [日本語](README.ja.md)

```text
› Fix the config parser
  · read src/config.ts
  edit src/config.ts +2 -1
  - oldValue
  + newValue
  Tests passed. The parser now preserves empty values.
›
```

## Install

Install the latest release with one command. No Bun runtime is required.

**macOS / Linux:**

```sh
curl -fsSL https://github.com/alfa-plus-laboratory/alfa/releases/latest/download/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://github.com/alfa-plus-laboratory/alfa/releases/latest/download/install.ps1 | iex
```

On Windows install [Git for Windows](https://gitforwindows.org) as well: alfa runs commands in its bash, and without it asks about every one. [What else is different there](docs/terminal.md#on-windows).

The installer downloads the compressed binary for your platform and verifies its SHA-256 checksum before unpacking it. It installs to `~/.local/bin` on macOS/Linux or `%LOCALAPPDATA%\Programs\alfa` on Windows. If that directory is missing from `PATH`, follow the command printed by the installer; it does not change your shell configuration or environment variables automatically. Then run `alfa` to set up your model.

You can also download a binary, raw or as `.gz`, and its checksum from [Releases](https://github.com/alfa-plus-laboratory/alfa/releases/latest).

**Update:**

```sh
alfa upgrade
```

**Uninstall:** first preview what will be removed:

```sh
alfa uninstall
```

Then uninstall with one command:

```sh
alfa uninstall confirm
```

This removes the installed binary, global configuration, saved credentials, session data, and the current directory's `.alfa/` if present. Other projects' `.alfa/` directories and `PATH` entries are left alone. On Windows, follow any printed cleanup command to remove the renamed executable after exit.

## Start and configure

```sh
alfa
alfa -m my-gateway/model-id -p "Explain this repository"
git diff | alfa -p "Review this change"
alfa --continue
alfa --resume
```

The first start asks for a provider, its address, a key and a model, and tests the connection with one short request. Nothing is saved before the test succeeds. Esc goes back to the first step.

`/model` switches the model, and `/settings` → **Providers & keys** adds, changes and tests providers. If a server doesn't list its models, enter the model's ID by hand. `alfa auth login`, `list` and `logout` do the same from a shell.

alfa speaks three protocols: `anthropic`, `openai-responses` (OpenAI's Responses API) and `openai-chat` (Chat Completions). A custom address starts with Responses; choose Chat Completions for a gateway or server without `/responses`.

Settings are in `~/.config/alfa/config.json`; keys are apart from them in `~/.local/share/alfa/auth.json`, which only your account can read. Environment variables win over both: `ALFA_MODEL`, `ALFA_KEY_<NAME>`, `ALFA_BASE_URL_<NAME>`, `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`.

### A model on your own machine

Any server with the Chat Completions API works: llama.cpp, vLLM, SGLang, Ollama, LM Studio. Choose **Local model** in the setup, or add its address in `/settings`; a key isn't needed.

- alfa asks the server which context window it runs with and plans with that number, or with a smaller one from your settings. It needs 16K tokens, and with less setup and `/model` don't take the model; 32K and more is where work gets comfortable. Start the server with the window you want: a larger number in alfa's settings doesn't make it bigger.
- If the server doesn't say its window, alfa assumes 32K and tells you. Set the real one in `/settings` → Model window. A known hosted model (Claude, GPT, Gemini, …) behind a gateway of your own keeps its full window and the full prompt.
- An endpoint counts as local if it needs no key or has a private address; `"local": true` or `false` on the provider decides otherwise. Local models and windows up to 64K get a short prompt and a short tool list. `"profile": "full"` or `"compact"` in the model's settings chooses by hand.
- Per model you can also set `sampling`, `thinkingBudget`, `extraBody`, and one or both halves of `limit`. `/effort none` turns thinking off where the server can.

## Conversation and tools

The conversation goes into the terminal's own scrollback: answers, errors, approvals and diffs stay there, and selecting and copying work as usual. `/detail` shows the last tool call in full, `/detail read` or `/detail <callID>` an earlier one. `/jobs` and `/agents` show background work.

While it works, the line above the input shows what it's doing and for how long; the rows below it show the plan's progress, subagents and background commands. The footer shows how full the context is, how much of the prompt came from the provider's cache, the tokens spent and the output speed.

- Enter sends. While alfa works, it sees your message at its next step. Ctrl-J / Alt-Enter inserts a newline (in Windows Terminal Ctrl-J).
- Esc interrupts. Ctrl-C clears or interrupts; twice on empty input exits. Ctrl-D exits.
- `/rewind` puts files, the conversation, or both back to before one of your messages. It needs no git. Changes made by shell commands are not covered.
- Shift-Tab cycles permission modes; Ctrl-L redraws the terminal. Type `@` to complete workspace paths; `/help` lists commands.
- Attach images with `@shot.png`, by dragging a file into the terminal, or with Ctrl-V (in Windows Terminal Alt-V) for a clipboard screenshot. Cmd-V pastes text only, so a copied image needs Ctrl-V; a pasted `data:image/…` URL (what "Copy image address" gives on Google Images) is attached too.
- `/settings` has everything else: theme, tool output, permissions, folders, trust, language, thinking and effort, compaction.

More in the [guide to the terminal](docs/terminal.md).

## Permissions

alfa works on its own by default (`auto`). Reads and edits in the workspace just happen; other actions are first checked by a model, which weighs how clearly you asked for them against what they could cost. Something risky you didn't ask for goes back to alfa to find another way, or to ask you. The first file it wants to read outside the workspace is asked about. The check costs an extra request to the model; `/settings` → Auto classifier chooses another model for it, or turns it off after a warning.

Shift-Tab switches between the modes; `--permission` sets one for a run.

| Mode | Runs by itself | Asks you |
|---|---|---|
| `confirm` | nothing | everything, reading included |
| `default` | reading, searching, commands that only look | edits, every other command, the network |
| `acceptEdits` | the same, and edits in the workspace | every other command, the network |
| `plan` | what changes nothing | whether to carry out the finished plan |
| `auto` | what passes the check described above | when it was blocked several times, when the check fails twice, and before the first read outside the workspace |
| `bypass` | everything, without a check | only what your own rules say |

A command only looks when that is plain to see: programs such as `ls`, `cat`, `grep`, `head`, `find -name` or `git log` with their everyday options, joined by `|`, `&&`, `||` or `;`. With a loop, a variable, `$(…)`, `xargs`, `awk` or an option alfa doesn't know, it counts as any other command. `mkdir`, `touch`, `cp` and `mv` inside the workspace count as edits.

An edit of a file that other programs run or trust (`.git`, CI workflows, shell start files) asks in `acceptEdits` too. `bypass` is not on Shift-Tab: it takes `--permission bypass`, `/permission bypass` or a host program and lasts for that session. Only the settings can make it permanent, after a warning.

`--permission dontAsk` is `default` with a refusal in place of each question. Your own rules in `config.json` hold in every mode:

```json
{ "permission": "default", "permissionModes": 2,
  "permissions": {
    "allow": ["Bash(npm test)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)", "Bash(docker *)"]
} }
```

In a command line a rule is matched on the plain text, as a guardrail for what alfa does in the ordinary way. A program can open any file and start any other; the border against that is the sandbox and the rights of your account.

A `Bash` rule is compared with each command of the line, also in loops, in `$(…)`, in `sh -c '…'` and behind `sudo`, `env`, `timeout` and their like. `git -C x push` is another command than `git push`, so to keep a program from being used, deny all of it: `Bash(docker *)`. `Read` and `Edit` hold in full for alfa's own tools; in a command line they cover redirections and the files named behind everyday programs such as `cat`, `cp`, `rm` and `sed -i`. The [guide](docs/terminal.md#your-own-rules) has the whole list.

`permission` is the mode to start in. Keep `"permissionModes": 2` next to it: without it, alfa reads `"default"` as versions before 0.20 meant it, which is `acceptEdits`, and says so.

This is judgment, not isolation: what alfa runs has your account's access, and the check can be wrong. An experimental sandbox for shell commands can be turned on in `/settings` → OS sandbox. With it, commands write only to the workspace, a temporary folder and what you granted; `.env` files, private keys and the usual places of credentials are hidden, and git's configuration and hooks and `.alfa` are read-only. It doesn't limit the network. It needs macOS, or Linux with bubblewrap (`bwrap`); on Windows it works inside WSL. While it is on and can't work, shell commands are refused.

## Scripts and other programs

`alfa -p "…"` writes the final answer to stdout and nothing else; tool lines go to stderr, and the exit code says whether the turn finished. In a pipe the answer comes in one piece at the end. Nobody can approve anything in such a run, so what would ask is refused; `--permission` sets the mode. `--output-format json` gives one line with the result. With `--input-format stream-json --output-format stream-json` a program drives a whole session, in the format of Claude Code; `alfa host <op>` looks after servers and stored sessions. [Running alfa from another program](docs/host.md) has the details.

## Skills, MCP and extensions

Skills are folders with a `SKILL.md`; `/<skill-name>` runs one. MCP servers are programs or addresses:

```json
{ "mcp": { "servers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } },
    "docs":   { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
} } }
```

`tools: { "include": […], "exclude": […] }` chooses which tools of a server are offered, `timeout` is in seconds. `/mcp` shows their state, `/mcp reconnect <name>` starts one again. A server that a repository defines in `.alfa/mcp.json` waits for `/mcp trust <name>`, again after every change to its definition. alfa waits up to 5 seconds for servers before the first request.

Extensions add tools, commands and hooks in TypeScript. They are listed by path and checksum in your own configuration and run with **the same access as alfa itself**. See the [extension API](docs/extensions.md) and an [example](examples/extension.ts).

## Privacy

Model requests go directly to the provider you configured. Web and MCP tools make requests of their own, and at most once a day an interactive session asks GitHub whether there is a new release; it is never installed by itself. There is no alfa account and no telemetry. Sessions, tool output and logs stay on your machine in `~/.local/share/alfa`, and can contain your project's content.

## Build

Bun ≥ 1.5 is required for source development. alfa uses [ripgrep](https://github.com/BurntSushi/ripgrep) for searches when it is installed, and its own search otherwise.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

`eval/` has coding tasks with acceptance tests and probes that compare two versions of alfa on one model ([instructions](eval/README.md)). `--report <file>` writes the token figures of a run.

Design history: [DESIGN.md](DESIGN.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md); security reports: [SECURITY.md](SECURITY.md); changes: [CHANGELOG.md](CHANGELOG.md). License: [Apache-2.0](LICENSE); third-party notices: [NOTICE](NOTICE).
