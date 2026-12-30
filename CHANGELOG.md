# Changelog

User-visible changes per release, starting with 0.12.20.

## 0.20.0

**alfa works with a model on your own machine, another program can drive it, and you can
take back what it did.**

This release also closes several security holes. Please update.

Local models

- alfa asks a local server (llama.cpp, vLLM, SGLang, Ollama, LM Studio) which window it
  really runs with and plans with that number. 32K tokens are enough to work with. Below
  16K setup and `/model` don't take a model and say how to start its server with more; a
  start with one still opens, so that you can choose another.
- **A server that doesn't say its window is taken to have 32K tokens**, no longer 256K, and
  alfa says so below the banner. Set the real one in `/settings` → Model window. Models with
  the name of a known hosted one (Claude, GPT, Gemini, …) behind a gateway of your own keep
  the full window, and no session is folded because of an assumed number.
- Local models and small windows get a short prompt and a short tool list. The other tools
  are still there, behind one called `more_tools`. `"profile": "full"` or `"compact"` in a
  model's settings chooses by hand.
- Sampling, thinking and effort follow what the server and the model family expect.
  `/effort none` turns thinking off where the server can. New settings per model:
  `sampling`, `thinkingBudget`, `extraBody`; per provider: `local`.
- While the server reads a long prompt, the running line shows how far it is. A server that
  is still loading its model is waited for, one that isn't there is an error within seconds.
- A tool call with a wrong name or a number written as text is put right and run. The same
  call again and again, a call that is never valid, an empty reply, a call written as text, an
  answer cut off half-way: alfa tells the model, and after a few tries ends the turn and says
  why. Commands are always run; only the same result many times in a row ends the turn, so
  waiting for a build is fine.
- alfa also asks whether the server takes images. One that doesn't gets a note in place of an
  image; before, every later message of that session failed.

Hosted models

- Claude and GPT models keep what they thought from one tool call to the next. With current
  Claude models it was lost.
- Claude Opus 5.6, Sonnet 5.6 and 5.5, Haiku 5.5 and Fable 5.2 are known with their window
  of 1M tokens. A Claude released later gets the same.
- A request the provider refuses, and a reply that breaks off, are errors with a reason. They
  looked like a finished answer before.
- A reply that broke off while the model was still thinking no longer spoils the requests
  after it.

Long work

- Room is made whenever a request would not fit, also in the middle of a turn, with `-p`, in
  a pipe and in subagents. Old tool results go first; only then is the older part
  summarised. The request being worked on stays as you wrote it (a very long one is cut in the
  middle), and so do the plan and the project notes.
- The model can look up what a summary left out.
- No single tool result fills the window any more. The rest of a long one is in a file that
  the model can search.

Undo

- `/rewind` puts files, the conversation, or both back to before one of your messages. It
  needs no git and still works after a restart. Changes made by shell commands are not
  covered, and the list says so.

Permissions

- **`default` asks before edits now**, and before every command that does more than look.
  What it was before is the new mode `acceptEdits`: edits in the workspace run, commands ask.
  If `default` was your saved mode, alfa switches you to `acceptEdits` at the first start and
  says so.
- What "only looks" is short and strict: commands such as `ls`, `grep`, `head`, `git log` with
  everyday options, joined by `|`, `&&`, `||` or `;`. Loops, variables, `$(…)`, `xargs`, `awk`
  and options alfa doesn't know ask like other commands. `mkdir`, `touch`, `cp` and `mv` inside
  the workspace count as edits. Where nobody can answer, the model is told what stood in the
  way and what works instead. `docs/terminal.md` has the list.
- `"permission": "default"` written by hand needs `"permissionModes": 2` next to it. Without
  it `-p` and hosts say on stderr that they start in `acceptEdits`.
- Tests and builds ask once, whatever they are written in, and "always" remembers them.
  Before, `npm test` ran without a question and `./gradlew test` asked every time.
- New modes: `acceptEdits`, `plan` and `bypass`. In `plan` nothing changes until you approve
  the plan. `bypass` runs everything your own rules allow. It is only reached with
  `--permission bypass`, `/permission bypass` or a host program and ends with the session; the
  settings can keep it, after a warning. `--permission dontAsk` refuses what would have asked.
- "Always allow" saves the command as it stands, and the card shows exactly what it saves. Only
  a few everyday ones, such as `npm test`, `pytest`, `cargo build`, `git commit` and
  `make lint`, are saved with whatever follows them. There is none for pushing, publishing,
  throwing uncommitted work away or changing servers. An approval counts in the workspace
  only, and wider ones saved by an older version are asked for again.
- Leaving `auto` no longer stops the running turn, subagents and background commands. The new
  mode holds from the next call on.
- The plan stays in the transcript, and instead of a yes or no you can type what should
  change.
- An approval card says in one line, in your language, why it asks.
- Your own rules: `permissions` with `allow`, `ask` and `deny` in `config.json`, for commands,
  files, web sites and MCP tools. They hold in every mode, and `/permission` lists them. In a
  shell line a rule is matched on the plain text, as a guardrail: with each command of the
  line, also behind `sudo`, `env` or in `sh -c`, with redirections, and with the files named
  behind everyday programs. A program can open any file and start any other; the border
  against that is the sandbox and the rights of your account. A misspelt tool name and a rule
  that could never apply, such as `Bash(a && b)` or `Read(.env, id_rsa)`, are errors that say
  how to write it. Rules in a `.alfa/config.json` of the project don't apply, and the start
  says so.
- A message from another session that may do less than this one, or that only plans, waits until
  you write. Before, it could have work done here that it wasn't allowed to do itself.
- grep never stops to ask. It skips files that may hold secrets and names them.
- In auto, throwing away uncommitted work, a forced push and publishing a package or an image
  need your own words. After two failed checks in a row you are asked.
  `classifier.timeout` sets how long a check may take.
- A mode alfa doesn't know, in `config.json`, is taken as `confirm`. It was `auto`.

Tools

- `edit` no longer changes text that only resembles what it was asked to replace, and puts
  the new text in as it is, dollar signs included. If the whole piece was only indented
  differently, it fits the new text to the file. `write` refuses to overwrite a file that
  is not UTF-8.
- After a change to TypeScript, JavaScript, JSON, Python or shell files the model hears at
  once about a syntax error that wasn't there before (Python and shell not on Windows).
- A command returns when it ends, even if it leaves a server running. That server becomes a
  background job you can read and stop. The result has the exit code of every part of a pipe,
  except on Windows.
- When a background command ends, the model hears of it and can go on or tell you. If you
  have gone on to something else, it hears of it with your next message, or after a few
  seconds. Closing the terminal window ends background commands; a run under nohup stays.
- Searching a large repository no longer freezes the program. ripgrep is used when it is
  installed. grep says when it searched no file at all, takes `*.ts,*.tsx` and `!*.md` as a
  filter and searches a folder that git ignores when it is asked for that folder. glob finds
  folders with brackets in their name, such as `app/[id]`.
- The timeout of a command is given in seconds, 30 minutes at most. `webfetch` takes
  `localhost:3000`.
- Ordinary configuration files no longer raise the warning about injected instructions.

MCP and skills

- MCP servers can be addresses (`url` and `headers`) as well as programs. `tools.include` and
  `tools.exclude` choose which tools of a server are offered.
- A server that died is started again by the next call. `/mcp reconnect <name>` does it at
  once. The first request waits up to 5 seconds for servers that are still connecting, so
  `-p` sees their tools.
- When the servers have too many tools for the list, those marked `anthropic/alwaysLoad` stay
  in it as long as they fit. The others are behind `more_tools`.
- `/<skill-name>` runs one of your skills. New built-in skill: `alfa-sandbox`. A skill's
  description may go over several lines.

For scripts and other programs

- **`-p` writes only the final answer to stdout.** In a pipe or a file it comes in one piece at
  the end; what the model says on the way, tool lines and notices go to stderr. A run you stop
  writes the answer as far as it had come. The exit code is not 0 when the turn failed, was
  interrupted, ran into a limit or gave no answer.
- Text piped into `alfa -p "…"` is added to the prompt.
- `--input-format stream-json --output-format stream-json` drives a whole session over stdin
  and stdout, in the format of Claude Code. `alfa host <op>` looks after servers and stored
  sessions. See `docs/host.md`.
- New options: `--output-format json`, `--session-id`, `--resume <id>`, `--fork-session`,
  `--append-system-prompt`, `--max-turns`, `--trust`, `--endpoint-stdin`,
  `--permission-mode`. An option or a word alfa doesn't know is an error now, and so is
  `--resume` without an id where nobody can choose from the list.
- `alfa auth login --no-key --base-url …` sets up a server that needs no key.

macOS and Windows

- macOS: with the OS sandbox on, https, here-documents in zsh, the git and the compilers of
  Xcode and Python environments work. The installer takes the program for Apple silicon also in
  a terminal under Rosetta. A screenshot with AM or PM in its name can be attached by its path.
- Windows: Git for Windows is found in any folder, by the `git` on your `PATH`. Alt-V pastes an
  image, because Windows Terminal keeps Ctrl-V for itself. `docs/terminal.md` says what is
  different there.

Security

- Shell commands are read by a real parser. What runs without a question goes through a second,
  much stricter reader, and gets an environment without your keys in every mode.
- A link in a repository that leads to a file which isn't there yet is followed before
  anything is written. It could create a file outside the workspace, or a git hook, without
  a question.
- git that only looks starts no program a repository's configuration names, nor one of its
  submodules', and alfa runs git in a folder only after you trusted it. Where the configuration
  names one, and in a linked worktree, `git status` asks. Project instructions, skills and notes that are links
  to files elsewhere are not loaded.
- alfa starts git, ripgrep and bubblewrap only from outside the workspace, and without your
  keys. With a folder of the project in `PATH`, a repository could bring its own `rg`, which
  then ran before you trusted the folder.
- On Windows a program in the project folder could start in place of the `npx` or `node` of an
  MCP server, and in auto files such as `.npmrc` and `.kube\config` in your home folder were read
  without a check.
- `webfetch` looks up a host name only after the request is approved. If the name leads into
  your own network, it asks again.
- A `check` that only looks runs without your keys and settings, like any such command.
- What zsh reads differently from bash is taken into account.
- The approval of a project's MCP server belongs to its exact definition, and `/mcp` shows
  the variables it is started with. If the repository changes it, alfa asks again. **Servers
  you trusted before ask once more.**
- `webfetch` refuses cloud metadata and other reserved addresses in every mode, and doesn't
  follow a public page into the local network, nor any page to a site that a rule denies.
- With the OS sandbox on, commands can no longer change git hooks, git's configuration or
  `.alfa`, which would run later outside of it. Common tools that failed there work again.
- Transcripts, keys and tool output can only be read by your own account, existing ones
  included.
- A web page or a tool's output can't pose as a message of alfa's to the model.

Also

- The program starts faster (on Linux about 40 ms instead of 190) and uses less memory.
  Downloads are about half the size.
- The status line shows the tokens this session has spent. `/think` and `/effort` are one
  setting now: `/think off` holds until you choose an effort again, and the line shows either
  at once.
- An answer to a question may begin with a digit. A digit only moves the cursor; Enter
  chooses.
- The first setup knows llama.cpp, Ollama, LM Studio and vLLM by name, needs no key for a
  server of your own, and Esc goes back to its beginning.
- `/help` lists every command. Chinese and Japanese texts were gone through, and menus and
  notices keep their shape on a narrow screen.
- `ALFA_NO_UPDATE=1` turns off the daily question for a new version.
- `/view` is gone. `--plain` and `--no-mouse` are accepted and do nothing.
- A turn that failed no longer runs one more tool, and Ctrl-C or a signal takes background
  jobs and MCP servers down with it, also with `-p`.
- Two alfa processes can't work on the same session at the same time; the second is told
  where it is open.
- Building from source needs Bun 1.5.

## 0.19.3

**Security: starting alfa in a folder no longer runs or loads that folder's files. Please
update.**

- Release binaries up to 0.19.2 let the runtime they are built on read `bunfig.toml` and
  `.env` from the folder alfa was started in, before the trust question. In a repository
  someone else wrote, that could run code or point a provider at another server. Both are
  off now, and the release fails if a built binary does it again. If you start alfa in
  folders you don't control, run `alfa upgrade` from a folder of your own first.
- `alfa upgrade` into a folder it can't write to, or onto a full disk, says so instead of
  hanging.

## 0.19.2

**The auto classifier can be turned off, after a warning.**

- `/settings` → Auto classifier has a new Off entry. Choosing it first spells out what
  you give up: in auto, deleting files, pushing, installing, sending data and reading
  secrets all run without review. Then it asks again, with the cursor on "keep it on".
  Meant for places where the damage stays contained, such as a throwaway container.
- While it is off, the startup banner says so in red and the status line shows
  `auto · classifier off`. Deny rules, the OS sandbox setting and the question before
  the first read outside the workspace still apply. Picking any classifier model turns
  it back on. The setting is saved as `"classifier": {"enabled": false}` in config.json.

## 0.19.1

**A model picked from `/model` is remembered.**

- Choosing a model on the screen that bare `/model` opens now saves it as the default,
  like `/model <provider>/<model>` always did; before, the next launch went back to the
  old one. If `$ALFA_MODEL` is set it still wins at startup, and the screen now says so.

## 0.19.0

**Dragging the window no longer garbles the screen, and the reply sits under its
signature.**

- Resizing the terminal window by dragging it no longer leaves stray rows of the old
  input box behind (on Konsole, a stack of `────` lines above the box). While the size
  is changing nothing is redrawn; the box is laid out once, at the final width, about a
  tenth of a second after you let go. A reply streaming during the drag keeps its place.
- The model's reply is indented two columns under `◆ alfa`, on every row, level with the
  tool lines and the `✻ worked` receipt. Lines break between words (and anywhere in CJK
  text), list items wrap under their text, and code blocks and quotes keep their bar on
  every wrapped row. A reply keeps the width it was printed at: after narrowing the
  window, earlier replies re-wrap raggedly; new ones use the new width.

## 0.18.0

**The plan row says which step is running, and a plan the model forgets to update gets
a nudge.**

- The pinned plan row now numbers the step in progress: working on step 1 shows `1/6`,
  not `0/6`. The bar counts finished steps plus half of the current one, so it moves as
  soon as a step starts and is never full before the last one is done.
- When the main agent's plan has unfinished steps and eight tool calls pass without an
  update, it gets a short reminder to tick off what it finished. You don't see the
  reminder; you see a plan that keeps up.
- The plan row updates the moment the model changes it, also with the animation off.
- A long think is worded differently on the running line: `thinking`, then `still
  thinking`, `thinking it through`, `deep in thought`, `working through it`.
- With thinking shown in full, the first words after a line break are no longer bright.
- The Google Programmable Search backend is removed: Google closed its Custom Search API
  to new customers and shuts it down on 2027-01-01. Searching uses Brave or Tavily when
  their key is set, DuckDuckGo otherwise; `websearch` no longer takes `page`.

## 0.17.0

**A question can come with the model's own pick, and agents keep talking to each other
when they should.**

- The `ask` card can mark one option as recommended: it is listed first with a
  `(recommended)` badge, the cursor starts on it, and Enter picks it. Optional — with no
  preference the model's order stands.
- A subagent always keeps `message`, its line back to the main agent, even when its
  tools are narrowed to read-only ones. Before, `["read", "glob", "grep"]` silently cut
  it, and a scout asked to report back mid-way could not.
- Two alfa sessions starting at the same moment no longer fail with "database is
  locked"; messages between sessions depend on both opening the same file.

## 0.16.2

**Resizing the window no longer throws the input box to the top or litters scrollback.**

- On resize only the live area at the bottom is redrawn. Before, the screen was cleared:
  the input box jumped to the top of an empty screen, and macOS Terminal and iTerm2 kept
  a copy of the old, re-wrapped frame in scrollback for every step of a window drag.
- The running line (`⢎⠑⣇ bash · 1m30s`) has a blank row above it, so it no longer reads
  as the last line of the output.

## 0.16.1

**The status rows sit under the input box, and the speed meter stops sinking while a
tool runs.**

- The plan, working subagents and background jobs moved from above the running line to
  under the input box, next to the footer. Each row starts with a label (plan / agents /
  jobs) in one column, and agent names are padded so what they are doing lines up.
- Up to three working subagents are listed one per row; the summary strip only appears
  past three. Three agents no longer fold into one name and "+2 more".
- The tok/s figure no longer counts a tool's run time as the model's writing time.
  During a long `bash` it used to drop steadily; it now holds the step's real rate.

## 0.16.0

**Agents talk to each other while they work: the main agent and its subagents, and alfa
sessions open side by side on one machine.**

- A new `message` tool. The main agent can message a subagent by name or session id:
  one that is working reads it at its next step, one still queued gets it in its brief,
  and one that has finished wakes up with its whole conversation. A subagent can message
  the main agent, and with `wait` it pauses until the answer comes back — the main agent
  can answer itself or ask you first. Calling it with no arguments lists who can be
  reached.
- Separate alfa sessions on the same machine can message each other by session id. What
  arrives is marked as coming from another agent, not from you: it never counts as your
  approval in auto mode, and the receiving agent acts on a request in it only when that
  fits what you asked it to do.
- Following up with a subagent is now a message to it; `task` no longer has `resume`.
  Asking to continue with a subagent no longer gets a warning about token cost.
- Subagents are working or finished; nothing is "removed" any more. The pinned row shows
  only the ones working, `/agents` lists the finished ones too, and `job kill`,
  `/agents <id> kill` and `/agents kill` stop a subagent's work without losing its
  conversation.
- Guidance on running subagents moved from the `alfa-subagents` skill into the `task`
  description, so the model no longer opens a skill before every dispatch. The skill is
  gone.

## 0.15.1

**Slash commands, questions and approvals each look like themselves instead of like the
model's answer.**

- A slash command is echoed as you typed it and its output hangs under a `⎿`, indented —
  `/context` or a `/think` flipped mid-turn no longer reads as part of the reply.
- The `ask` tool's question is a card at the bottom: a `❯` cursor that ↑/↓ move, digits
  that pick, and a type-your-own row you reach just by typing. Multiple choice ticks
  `[✓]` and submits from a Done row; `←` goes back with the earlier answer still there
  and `→` keeps it. Once answered, each question and its answer stay under the call —
  also in a resumed session.
- The approval card has the same shape: the operation set off in bold, "Proceed?", then
  numbered choices under a cursor that starts on allow once (so ⏎ alone still allows
  once; y/s/a/n still work). The draft box only shows when it has text or you switch to
  it, and an input method eating the letter keys gets a one-line note on the card. The
  receipt under the tool line now says ✓/✗ and the choice in words.
- In confirm mode a question no longer comes after an approval card asking whether it
  may be asked (`⚠ Approve · ask` with just `*` in it). A rule you set for `ask` still
  applies.

## 0.15.0

**The screen shows what it's doing: a moving alfa mark, a turn clock, the thinking tail,
pinned progress for the plan, subagents and background jobs, and a richer footer.**

- While a turn runs, the line above the input box has the alfa mark, animated, the phase
  (`thinking`, `writing`, the running tool, `retrying in 3s`) and a turn clock. Idle
  still redraws nothing. Settings → Animation turns it off.
- The model's thinking shows as a two-row tail while it streams, and a
  `∴ thought 8.2s` line stays behind for blocks over a second. Settings → Thinking display
  switches to the full thinking in the transcript (as `--reasoning` does) or off.
- Every turn ends with `✻ worked 1m23s · 7 steps`.
- Pinned rows above the input box: the plan's progress and current item (one row, not the
  whole checklist), every subagent not yet killed — running, queued or suspended — and
  background processes still running. A hundred subagents still fit one row.
- Subagents can be **suspended** or **killed**. A suspended one (also any that finished on
  its own) keeps its memory and the main agent can wake it with `task resume`; a killed
  one is removed for good. The `job` tool has both actions, and its description tells the
  model to kill a subagent it judges won't be needed again and suspend it otherwise.
  `/agents <id> suspend`, `/agents <id> kill` and `/agents kill` do the same for you.
  Before, `job kill` only stopped a subagent and answered "Stopped" even for one that had
  already stopped, so "kill the others" left them listed.
- After the first checklist, a todo update prints only the items that changed. A plan can
  now be dropped (`todo` with `clear: true`); before, the model had no way to remove one
  and left a placeholder step pinned instead.
- The footer adds a context bar, the actual cache hit rate (as in `/cache-hit`, first
  requests excluded) and the latest output speed in tokens per second.
- At launch the empty input box shows one tip, labelled `tips` — `/` for commands, or
  `/compact` when a resumed session is nearly full, `/upgrade` when a new version is out.
  Once you send the first message the box stays empty.
- A `task` model name that differs from the configured one only in case
  (`MiniMax/MiniMax-M3` for provider `MINIMAX`) now resolves instead of failing, and a
  `task` line shows the subagent's name and brief instead of a bare `● task`.
- The live area rewrites only the rows that changed, instead of redrawing the whole block.

## 0.14.1

- A path glued to Chinese or Japanese text before it (`这是什么/Users/me/shot.png`,
  `看一下@shot.png`) now attaches the image. Before, only a path after a space did, and
  the model got the bare path instead.
- Pasting a `data:image/…;base64,` URL (what "Copy image address" gives on most Google
  Images results) saves it as a file and puts its `@path` in the line, like ctrl-v.
  Before, it was sent as tens of KB of text the model couldn't view.
- The system prompt says attached images are in the user's message, to be looked at
  directly. `read` on an image says so too, instead of "binary file", which had models
  decoding and OCRing a picture they had already been given.

## 0.14.0

**Reasoning effort, image input, and subagents with their own model, effort and tools.**

- `/effort low|medium|high|xhigh|max|default` sets how hard the model thinks (also in
  `/setting`, `--effort` for one run). It is sent as Anthropic's `output_config.effort`,
  Responses' `reasoning.effort` or Chat Completions' `reasoning_effort`. Claude models get
  the nearest level they support; `default` sends nothing.
- Fable 5 / 5.1, Mythos and Opus 5.5 no longer fail when extended thinking is off:
  thinking can't be disabled on them, and alfa used to send `disabled` anyway.
- Attach images with `@shot.png`, by dragging a file into the terminal, or with ctrl-v
  (clipboard screenshot). PNG, JPEG, GIF, WebP; large images are shrunk on macOS. Every
  model is assumed to take images; for a text-only one, set `"images": false` on its
  provider or model and it gets a one-line note instead. A failed turn in a conversation
  with images says so.
- The `task` tool takes `model`, `effort` and `tools`, so a subagent can run on a cheaper
  model, think less, or be limited to read-only tools. `job list` and the approval card
  show the setup.
- A subagent that fails right away (bad credentials, unknown model) now reports the real
  error to the agent that started it, instead of "It said nothing."

## 0.13.1

- On Linux, the sandbox checks that bubblewrap actually runs instead of only that it is
  installed. On Ubuntu 23.10+, where AppArmor blocks bwrap's user namespaces, alfa now
  says so and explains the fix. Before, it reported the sandbox as on and failed every
  shell command with "setting up uid map: Permission denied".
- Two tests no longer depend on the machine: a glob check that relied on `~/.ssh`
  existing, and a cache test that broke when colors were on. A wildcard in a directory
  part of a path now always goes to review in auto mode.

## 0.13.0

**Auto mode now works like Claude Code's: code nobody reviewed doesn't run unreviewed.**

- Project build/test scripts, workspace scripts and `git add` / `commit` / `fetch` go to
  the classifier instead of running directly. The classifier is shown the code the command
  will actually run: package.json scripts with their pre/post hooks, the Makefile recipe
  and its prerequisites, and the head of a script file.
- Edits to protected paths go to the classifier even inside the workspace. These include
  `.git`, `.alfa`, `.claude`, `.husky`, `.vscode`, shell rc files, package-manager rc
  files, hook configs and `.mcp.json`.
- Deny rules apply in auto.
- After 3 blocks in a row or 20 in total, auto pauses and asks you about the next blocked
  operation. Approving it resumes auto.
- The OS sandbox setting applies in every permission mode. Auto no longer turns it off.
- The first file read outside the workspace in auto asks once. Answering "always" saves
  `autoOutsideReads: true` in config.json.
- Output from bash, grep, background jobs and ssh, and subagent reports, is checked for
  prompt injection before the model reads it.
- Fixed fast-path bypasses: a committed bare repository's git config, `find -fprint0`,
  `~user` paths, symlinked `mkdir`/`touch` targets, glob-named secrets, and case variants
  of protected and secret paths.
- The Agentflow settings now show the default concurrency when turned on (6).

## 0.12.20

- Skills in `~/.claude/skills` go on the shelf instead of loading in every folder. A
  repository's own `.claude/skills` still loads.
