# alfa

A local-first coding agent for your terminal. Bring your API endpoint and model, read the conversation, inspect changes, and keep typing.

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

Shell commands can be isolated with macOS Seatbelt or Linux bubblewrap (`bwrap`, installed through your OS package manager). This sandbox is optional and off by default: `/settings` → OS sandbox. While it is on and there is no working backend, shell commands are refused; file tools remain available. On Windows it works in WSL with bubblewrap.

## Start and configure

```sh
alfa
alfa -m my-gateway/model-id -p "Explain this repository"
git diff | alfa -p "Review this change"
alfa --continue
alfa --resume
```

First launch guides you through a provider template or custom API, protocol, address, hidden key, a model from the provider's list or by its ID, and an actual connection test. The model becomes the default. Esc goes back to the first step; nothing is saved before the test succeeds.

Use `/settings` → **Providers & keys** to add, edit, enable, disable or delete providers and model records, or test a connection. `/model` opens a searchable model picker. Settings show current values; use arrows and Enter to select, type to search, and Esc to go back. `/model provider/model` remains available and remembers the default unless `ALFA_MODEL` overrides it. Discovery is optional: an unsupported `/models`, a network error, or an incomplete list never means “no models”. Servers on this machine or in your own network can do without a key.

Named providers share three protocol adapters: `anthropic`, `openai-responses` (OpenAI-compatible Responses API), and `openai-chat` (OpenAI-compatible Chat Completions). New custom endpoints default to Responses; select Chat Completions explicitly for older gateways without `/responses`. Templates supply defaults, not separate integrations. Custom authentication headers and disabled discovery are supported.

`config.json` stores ordinary configuration; `auth.json` stores credentials separately with mode 0600. Environment variables override saved values: `ALFA_MODEL`, `ALFA_KEY_<NAME>`, `ALFA_BASE_URL_<NAME>`, and the existing `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` and `OPENAI_API_KEY` / `OPENAI_BASE_URL`. Settings show the effective key and endpoint sources. Keys are hidden or masked; there is no show-key command. `alfa auth login/list/logout` remains supported.

### A model on your own machine

Any server with the Chat Completions API works: llama.cpp, vLLM, SGLang, Ollama, LM Studio. Add it in `/settings` with the Chat Completions protocol and its address; a key isn't needed.

- alfa asks the server which context window it runs with and plans with that number, or with a smaller one from your settings. It needs 16K tokens, and with less setup and `/model` don't take the model; 32K and more is where work gets comfortable. Start the server with the window you want: a larger number in alfa's settings doesn't make it bigger.
- If the server doesn't say its window, alfa assumes 32K and tells you. Set the real one in `/settings` → Model window. A known hosted model (Claude, GPT, Gemini, …) behind a gateway of your own keeps its full window and the full prompt.
- An endpoint counts as local if it needs no key or has a private address; `"local": true` or `false` on the provider decides otherwise. Local models and windows up to 64K get a short prompt and a short tool list. `"profile": "full"` or `"compact"` in the model's settings chooses by hand.
- Per model you can also set `sampling`, `thinkingBudget`, `extraBody`, and one or both halves of `limit`. `/effort none` turns thinking off where the server can.

## Conversation and tools

The terminal's native scrollback is the permanent transcript. Answers, errors, approvals and edit/write diffs stay visible; the input area shows only current activity. `/detail` retrieves the most recent full tool record; `/detail read` or `/detail <callID>` selects records. `/jobs` and `/agents` show background work. Native selection and copying work without mouse capture.

While it works, the line above the input shows what it's doing (thinking, writing, which tool), a turn clock and the tail of its thinking; pinned rows show the plan's progress, subagents that are working (a finished one keeps its memory, and the main agent can message it to pick up where it left off) and background processes. The footer shows how full the context is, the actual prompt-cache hit rate, what the session has spent and the output speed.

- Enter sends; while running it supplements or queues input. Ctrl-J / Alt-Enter inserts a newline.
- Esc interrupts. Ctrl-C clears or interrupts; twice on empty input exits. Ctrl-D exits.
- `/rewind` puts files, the conversation, or both back to before one of your messages. It needs no git. Changes made by shell commands are not covered.
- Shift-Tab cycles permission modes; Ctrl-L redraws the terminal. Type `@` to complete workspace paths; `/help` lists commands.
- Attach images with `@shot.png`, by dragging a file into the terminal, or with Ctrl-V for a clipboard screenshot. Cmd-V pastes text only, so a copied image needs Ctrl-V; a pasted `data:image/…` URL (what "Copy image address" gives on Google Images) is attached too.
- `/settings` also covers themes (terminal / dark / light), compact or expanded tool output, permissions, path grants, project trust, language, checks, subagent concurrency, thinking, reasoning effort and compaction. Changes return to the settings list.
- `/context`, `/compact`, `/check`, `/trust`, `/language`, `/think`, `/effort`, `/agentflow`, `/resume`, `/clear`, `/skills`, `/mcp`, `/init`, `/history-clean` and `/reset` remain available.

`view` / `panels` keys from the old full-screen interface are ignored and removed on the next configuration save. `-p` and piped input do not acquire the interactive terminal.

## Permissions

alfa works on its own by default (`auto`). Reads and edits in the workspace just happen; anything else goes past a classifier that weighs how clearly you asked for it against what it could cost. Something risky you didn't ask for goes back to alfa to find another way, or to ask you. Reaching outside the workspace asks you first; `/access` manages what you've granted. If you'd rather run without the classifier (in a throwaway container, say), `/settings` → Auto classifier can turn it off after a warning.

Shift-Tab switches between the modes; `--permission` sets one for a run.

| Mode | Runs by itself | Asks you |
|---|---|---|
| `confirm` | nothing | everything, reading included |
| `default` | reading, searching, commands that only look | edits, every other command, the network |
| `acceptEdits` | the same, and edits in the workspace | every other command, the network |
| `plan` | what changes nothing | whether to carry out the finished plan |
| `auto` | what passes the check described above | what you did not clearly ask for |
| `bypass` | everything, without a check | nothing |

A command only looks when that is plain to see: programs such as `ls`, `cat`, `grep`, `head`, `find -name` or `git log` with their everyday options, joined by `|`, `&&`, `||` or `;`. With a loop, a variable, `$(…)`, `xargs`, `awk` or an option alfa doesn't know, it counts as any other command. `mkdir`, `touch`, `cp` and `mv` inside the workspace count as edits.

An edit of a file that other programs run or trust (`.git`, CI workflows, shell start files) asks in `acceptEdits` too. `bypass` is not on Shift-Tab: it takes `--permission bypass`, `/permission bypass` or a host program and lasts for that session. Only the settings can make it permanent, after a warning.

`--permission dontAsk` is `default` with a refusal in place of each question. Your own rules in `config.json` hold in every mode:

```json
{ "permission": "default", "permissionModes": 2,
  "permissions": {
    "allow": ["Bash(npm test)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)"]
} }
```

`permission` is the mode to start in. Keep `"permissionModes": 2` next to it: without it, alfa reads `"default"` as versions before 0.20 meant it, which is `acceptEdits`, and says so.

This is judgment, not isolation: what alfa runs has your account's access. An experimental OS sandbox for shell commands can be turned on in `/settings`. With it, commands write only to the workspace, a temporary folder and what you granted; files that hold secrets are hidden, and git's configuration and hooks and `.alfa` are read-only.

## Scripts and other programs

`alfa -p "…"` prints the answer on stdout and nothing else; tool lines go to stderr, and the exit code says whether the turn finished. `--output-format json` gives one line with the result. With `--input-format stream-json --output-format stream-json` a program drives a whole session, in the format of Claude Code; `alfa host <op>` looks after servers and stored sessions. [Running alfa from another program](docs/host.md) has the details.

## Extend and evaluate

Skills are folders with a `SKILL.md`; `/<skill-name>` runs one. MCP servers are programs or addresses:

```json
{ "mcp": { "servers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } },
    "docs":   { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
} } }
```

`tools: { "include": […], "exclude": […] }` chooses which tools of a server are offered, `timeout` is in seconds. `/mcp` shows their state, `/mcp reconnect <name>` starts one again. A server that a repository defines in `.alfa/mcp.json` waits for `/mcp trust <name>`, again after every change to its definition. alfa waits up to 5 seconds for servers before the first request.

The versioned external API supports tools, before/after tool events, `/x:name` commands, and plain-text notifications. Configure reviewed extensions by absolute path and SHA-256 in global config; they have **host privileges**. See [extension API](docs/extensions.md) and [example](examples/extension.ts).

Three reproducible coding tasks cover CSV parsing, a multi-package API migration and retry cancellation. [Evaluation instructions](eval/README.md) explain independent acceptance tests, elapsed time, usage, pricing, approvals and interruption/resume runs. `eval/probes` compares two versions of alfa on the same model. Fixture validation is not a model success score. No comparison with other agents is claimed.

Use `--report /absolute/report.json` to save invocation usage, request roles and available cache diagnostics. OpenAI Responses models can opt into the experimental `openai-codex` prompt profile and native patch tool through their model configuration; see the built-in `alfa-config` skill.

## Build

Bun ≥ 1.5 is required for source development. alfa uses [ripgrep](https://github.com/BurntSushi/ripgrep) for searches when it is installed, and its own search otherwise.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

Model requests go directly to your configured provider. Web and MCP tools can make additional network requests. Sessions are stored locally in SQLite; tool output and debug logs can contain project content. There is no alfa account or telemetry service.

Design history and boundaries: [DESIGN.md](DESIGN.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md); security reports: [SECURITY.md](SECURITY.md); changes: [CHANGELOG.md](CHANGELOG.md). License: [Apache-2.0](LICENSE); third-party notices: [NOTICE](NOTICE).

Setup uses a five-step wizard: provider → connection → credentials → model → review and test. Use arrow keys and Enter, or type to filter choices. Templates hide advanced settings until needed; failed tests keep the draft editable. Type `/` in chat for command completion or `@` for workspace paths. Concurrent requests recheck earlier approvals before asking; approval keys cannot spill into chat.
