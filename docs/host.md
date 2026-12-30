# Running alfa from another program

Three ways, from small to large: one prompt (`-p`), a session over stdin and stdout, and `alfa host` for everything outside a session.

## One prompt

```sh
alfa -p "Which tests cover the parser?"
git diff | alfa -p "Review this" --output-format json
```

- `text` (default): the final answer on stdout and nothing else. In a pipe or a file it comes in one piece when the run is over, on a terminal while the model writes it. Tool calls, notes, errors and what the model says before a tool call go to stderr. A run stopped with Ctrl-C or SIGTERM (not on Windows, where that ends it at once) writes the answer as far as it had come.
- `json`: one line, the `result` line described below.
- `stream-json`: every step as a line, then the result.

Text that is piped in follows the prompt. The exit code is 0 for a finished turn, 1 for a failed one, 2 for a wrong command line, 130 for an interrupted run and 141 when the reader of stdout went away. Nobody can approve anything in such a run: what would ask is refused, and the model is told so. Pick the mode with `--permission-mode`; to let it edit files, `acceptEdits` is the least.

## A session over stdin and stdout

```sh
alfa --input-format stream-json --output-format stream-json [options]
```

Both directions are JSON, one object per line, in the shapes of Claude Code's `stream-json`, so a program that drives Claude Code this way can drive alfa. Lines are at most 7 MB. stderr is for people; its last lines say why a process ended. `not_configured: …` there means that no model is set up that could be used.

| Option | |
|---|---|
| `--session-id <uuid>` | id of the new session |
| `--resume <id>` | go on with that session; with `--fork-session` in a copy. The id is needed: nobody can choose from a list here |
| `--model <provider/model>`, `--effort <level>` | for this session, nothing is saved |
| `--permission-mode <mode>` | `default` (edits and commands ask), `acceptEdits` (commands ask), `plan`, `auto`, `bypassPermissions`, `dontAsk` (what would ask is refused) |
| `--append-system-prompt <text>` | added to the end of the system prompt |
| `--trust` | use the instruction files of the folder, for this run |
| `--max-turns <n>` | model requests per message at most |
| `--endpoint-stdin` | the first line names the model server, see below |

### Lines in

- `{"type":"user","uuid":"…","message":{"role":"user","content":"…"}}`. Content is text or a list of `text` and `image` blocks. A message sent during a turn is taken in between two steps.
- `{"type":"control_request","request_id":"…","request":{"subtype":"…"}}`. Each one is answered, an unknown one with an error: `initialize`, `interrupt` (`send_now`, `spare_background_tasks`), `set_model`, `set_permission_mode`, `set_max_thinking_tokens`, `apply_flag_settings`, `get_context_usage`, `cancel_async_message`, `rename_session`, `rewind_files`, `stop_task`, `background_tasks`, `mcp_status`, `mcp_reconnect`, `mcp_toggle`.
- `apply_flag_settings` takes `effortLevel`, `permissions` (`allow`, `ask`, `deny`) and, under any key that ends in `alfa`, limits for the session: `contextWindow`, `maxOutputTokens` and `compactAt` (percent of the window). They can only lower what the server gives. Settings alfa doesn't know are ignored.
- The `permissions` are rules as in `config.json`, and hold in every mode, `bypassPermissions` included. In a shell line a rule is matched on the plain text, as a guardrail; a program can open any file and start any other, and the border against that is a sandbox around alfa. [Your own rules](terminal.md#your-own-rules) says what they cover. One that can't be read or could never apply is answered with an error that names it.
- `{"type":"control_response",…}`: the answer to a request of alfa's.

When stdin closes, the running turn is finished and the process ends. SIGTERM stops the turn first. Both still write its result. Windows has no SIGTERM: ending the process there loses the result and leaves background commands running, so send `interrupt` and close stdin.

### Lines out

- `system/init` first, and again when the model, the mode or the tools have changed.
- `user` and `assistant`, one content block per line. A message keeps the `uuid` it was sent with. The ids are the same in the stored transcript.
- An `assistant` line with `error` is not the model's: it says why a request failed. The kinds are Claude Code's (`authentication_failed`, `rate_limit`, `overloaded`, …) and three more: `endpoint_unreachable`, `model_loading` and `context_overflow`.
- `result`, once per turn, however it ended: `success` (`is_error` tells a failed one), `error_during_execution` after an interrupt, `error_max_turns`. A turn without an answer says why in `terminal_reason`: `empty`, `truncated`, `leaked-tool-call`, `loop`, `step-limit`, `context-too-small`, `error` or `interrupted`.
- `control_request` with `can_use_tool`: may this call run? Questions to the user come as the tool `AskUserQuestion`, a finished plan as `ExitPlanMode`. An `updatedInput` in the answer takes the place of the whole input, so a field that is missing is taken out; the call doesn't run then, and the model sends it again as changed. A command with a folder of its own is shown as `cd <folder> && <command>`; if the `cd` is gone from the answer, it runs in the folder of the session. `permission_suggestions` names the rules that an "always" would store, for a command mostly the command as it stands. `control_cancel_request` withdraws one. `mcp_message` calls a tool the host offered in `initialize`.
- `command_lifecycle`: a message was `queued`, `started`, `completed` or `cancelled`.
- `system/task_started`, `task_progress`, `task_notification`, `background_tasks_changed`: subagents and commands in the background. A process with tasks in that list is still working, also between two turns: the report of a subagent, or the end of a command in the background, starts a turn that no message asked for, and its `result` has no `user_message_uuid`. If the user has gone on to something else since the command was started, its end waits a few seconds and goes along with a message that comes meanwhile.
- `system/status`, `compact_boundary`, `api_retry`.
- `system/partial`: what is being written right now, at most twice a second. `phase` is `prefill` (the server reads the prompt: `processed`, `total`, `cached`), `text` or `tool` (`tool_name`, `target`). For display only; the finished block replaces it.

### A model for one run

With `--endpoint-stdin` the first line of stdin is

```json
{"kind":"llm_endpoint","base_url":"http://127.0.0.1:8080/v1","protocol":"openai-chat","auth_style":"bearer","key":"…","model":"name","context":32768}
```

This server is the only one the run knows; the configuration and the environment of the machine are not a second choice. The key stays in memory. It is on no command line, in no log, and no command of the model can read it from its environment.

## `alfa host <op>`

Arguments as JSON on stdin, one line `{"ok":true,"data":…}` or `{"ok":false,"error":"code: detail"}` on stdout.

| Op | Arguments | |
|---|---|---|
| `probe` | | version, the configured model, its window as the server reports it |
| `discover` | `type`, `base_url`, `api_key` | what answers at an address: models, windows, images |
| `configure` | `provider` (`id`, `type`, `base_url`, `api_key`, `no_key`, `local`), `model`, `context`, `max_output`, `vision` | store a provider and make its model the default. `type` is `openai-chat` (local servers, and what is taken without one), `openai-responses` or `anthropic` |
| `list_sessions` | `limit`, `include` | newest first, without subagents. `entrypoint` is `cli`, or `host` for a session a program started |
| `read_transcript` | `path`, `before`, `max_bytes`, `subagents` | a page of a session, going backwards: the last one without `before` or with 0 |
| `transcript_image` | `session_id`, `uuid`, `k` | an image that a page left out: the fields `s`, `u` and `k` of its `ref`. `{"kind":"image","mime","b64"}`, or `too_large` |
| `rename_session`, `delete_session` | `session_id`, `title` | an open session is not deleted |
| `usage_scan` | `budget_ms` | tokens per session, hour and model |

A key can go in and never comes out: `key_set` says whether there is one. `discover` never sends a stored key, and `configure` forgets it when the address changes.

`context` and `vision` are choices of the user. Without them nothing is stored: alfa asks a server of the user's own at every start, and `probe` then says `"context_source":"server"`. A `context` above what the server runs with isn't stored either: `warning` then begins with `window:` and names the server's. If the server can't be asked, `configure` answers with the reason (`unreachable`, `auth_failed`, …); `need_context` means that it answered and doesn't know.
