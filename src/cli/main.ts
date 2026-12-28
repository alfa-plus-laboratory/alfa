/**
 * CLI entry point. Wires all the parts together.
 *
 * ── Three run modes, one shared assembly ──
 *   -p "…"                run once and exit. No live area; output clean enough to pipe.
 *   interactive + TTY     an input box pinned at the bottom (shell.ts), output flows
 *                         past above it.
 *   interactive + pipe    can't take over the terminal, falls back to reading line by
 *                         line. CI and `echo … | alfa` take this path.
 *
 * The only differences are "who supplies the next message" and "is there a live area";
 * below that, the session is the same one, and it is assembled in host/session.ts. This
 * file holds the flags, the onboarding and the terminal's view of the session; the slash
 * commands are in slash.ts.
 *
 * ── Must drain before exiting ──
 * See agent/runner.ts. Exit without waiting for cleanup and the child processes bash
 * started get adopted by init and keep running.
 */
import { debuggerMenu } from "./debugger.ts"
import { redact } from "../util/redact.ts"
import { settings } from "./settings.ts"
import { terminalForm, type Form } from "./form.ts"
import { InputCancelled } from "./secret-input.ts"
import { bwrapBlocked, sandboxBackend } from "../security/sandbox.ts"
import { sandboxStartupMessage } from "./sandbox-message.ts"
import { homedir } from "node:os"
import { join, relative, resolve, isAbsolute } from "node:path"
import { parseArgs } from "node:util"
import { answerText } from "../agent/answer.ts"
import type { UIEvent } from "../agent/events.ts"
import { buildRegistry, defaultModelSpec } from "../llm/setup.ts"
import { resolveShell } from "../env/shell.ts"
import { setModelChoices, setSkillChoices } from "./commands.ts"
import { manualSetupHint, onboard, repairInvalidProviderType } from "./onboard.ts"
import { VERSION as ALFA_VERSION } from "../update/release.ts"
import { upgrade, sweepParkedBinary } from "../update/upgrade.ts"
import { checkForUpdate } from "../update/check.ts"
import { performReset, type ResetTarget } from "./reset.ts"
import { loadConfig, rememberPermission, renewPermissionMode, saveConfig, InvalidProviderTypeError } from "../config/config.ts"
import { setInterfaceLanguage, t, uiText } from "../i18n/index.ts"
import { loadAuth, readableByOthers } from "../config/auth.ts"
import { authCommand, authUsage } from "./auth.ts"
import { parseModelRef } from "../llm/registry.ts"
import { isReasoningEffort, NoCredentialsError, REASONING_EFFORTS, UnknownModelError, type ModelInfo, type ModelRef } from "../llm/types.ts"
import { discoverInstructions } from "../prompt/instructions.ts"
import { forgetMachineModels, readEndpoint } from "../host/endpoint.ts"
import { inputLines, pipedText } from "../host/input.ts"
import { hostCommand, storedSession } from "../host/ops.ts"
import { TurnQueue } from "../host/queue.ts"
import { openSession } from "../host/session.ts"
import { skillCommands, skillTurn } from "../host/skill-command.ts"
import { Driver, LineWriter, ResultWriter } from "../host/stdio.ts"
import { isUUID } from "../host/stream-json.ts"
import { ContextTooSmallError, finished, SessionExistsError, SessionInUseError, UnknownSessionError, type HostOptions, type HostSession, type HostView, type Notice } from "../host/types.ts"
import { trustConcernNote } from "../host/trust.ts"
import { firstFolderReview } from "./trust.ts"
import { discoverMemories } from "../prompt/memory.ts"
import { MODE_NAMES, parseMode, WIRE_MODES, type ModeChoice } from "../permission/mode.ts"
import { killAll as killAllJobs } from "../tool/bash/jobs.ts"
import { ask } from "./ask.ts"
import { hangupIgnored } from "../env/hangup.ts"
import { PRODUCT, programName } from "../env/program.ts"
import { findProjectDirsCommand, performUninstall, runningFromSource, uninstallScope } from "./uninstall.ts"
import { findWorkspaceRoot, homePath } from "../fs/workspace.ts"
import { dataDir } from "../util/xdg.ts"
import { captureWarnings } from "../util/warnings.ts"
import { confirm, type ApprovalDraft } from "./confirm.ts"
import { Editor } from "./editor.ts"
import { appendHistory, loadHistory, trimHistory } from "./history.ts"
import { Keyboard, terminalGone } from "./keyboard.ts"
import { LiveRegion } from "./live.ts"
import { FileIndex } from "./mentions.ts"
import { displayPath, saveClipboardImage, saveDataImages } from "../host/attachments.ts"
import { pickSession } from "./picker.ts"
import { compact as compactNumber } from "../util/format.ts"
import { commandLines, Renderer, userLines } from "./render.ts"
import { Shell } from "./shell.ts"
import { Activity, turnReceipt } from "./activity.ts"
import { footerLines } from "./footer.ts"
import { pinnedRows } from "./pinned.ts"
import { Tips } from "./tips.ts"
import { aggregateCacheDiagnostics } from "../llm/cache/index.ts"
import { brandMark, clearInteractiveViewport } from "./brand.ts"
import { setColorEnabled, theme, setTheme, currentTheme, type ThemeName } from "./theme.ts"
import {
  CLEAN_HISTORY_DAYS, expandOneShot, expanded, initCommand, isLiveCommand, pipedResumeTarget, quarters, restore, resumeCommand,
  sessionChoices, slashCommand, upgradeLine, type InteractiveDeps, type SlashOutcome,
} from "./slash.ts"

/**
 * The version comes from package.json (bun inlines the JSON into the binary at compile
 * time).
 *
 * Write it down in three places and sooner or later you get "the banner says 0.3.0, the
 * release page says v0.4.0" — and before a release CI checks that the tag matches it
 * (see .github/workflows/release.yml)
 */
const VERSION = ALFA_VERSION

/**
 * How long to allow for shutdown once the terminal is gone.
 *
 * This isn't about "is it enough" — a normal shutdown finishes in a few hundred ms. It's
 * the fallback for the case where shutdown **can't finish**: with no terminal nobody can
 * see that it's stuck, so on timeout we leave anyway.
 */
const HANGUP_SHUTDOWN_MS = 3_000

/**
 * Help is built on the fly rather than hard-coded as a constant: the name in the command
 * examples has to match the one the user just typed. See env/program.ts — it may be
 * invoked under another name.
 */
function usage(): string {
  const me = programName()
  return `${PRODUCT} ${VERSION}${me === PRODUCT ? "" : ` (as ${me})`}

Usage:
  ${me} [options]              start an interactive session
  ${me} -p "<prompt>"          run one prompt and exit; text piped in is added to it
  ${me} auth <cmd>             manage saved API credentials
  ${me} upgrade [--force]      replace this binary with the latest release
                              (also /upgrade inside a session)
  ${me} uninstall              remove alfa and everything it stored
                              (lists what goes first; add "confirm" to do it)
  ${me} host <op>              for programs that manage alfa: JSON in, JSON out

Options:
  -p, --prompt <text>   non-interactive: run once, print the answer, exit
  -m, --model <spec>    provider/model (default: $ALFA_MODEL)
  -c, --cwd <dir>       working directory (default: current)
      --continue        pick up the most recent session in this directory
      --resume [id]     go on with this session; without an id, choose from a list
      --session-id <id> id of the new session, a UUID
      --fork-session    with --resume or --continue: go on in a copy
      --report <path>   write machine-readable invocation metrics
      --thinking        enable extended thinking where supported
      --effort <level>  none | low | medium | high | xhigh | max (default: provider's)
      --reasoning       show the model's reasoning as it streams
      --no-color        disable ANSI colors
      --no-markdown     print the model's replies as raw text
      --plain           compatibility alias (scrollback is now the default)
      --no-mouse        compatibility alias; native selection is always enabled
      --permission <m>  confirm | default | acceptEdits | plan | auto (shift-tab
                        switches between these), or bypass | dontAsk
      --permission-mode <m>
                        the same, by the names other programs use:
                        default | acceptEdits | plan | auto | bypassPermissions | dontAsk
      --trust           use this folder's instruction files, for this run
      --append-system-prompt <text>
                        added to the end of the system prompt
      --max-turns <n>   model requests per prompt at most
      --output-format <f>
                        with -p: text | json | stream-json
      --input-format <f>
                        text | stream-json (JSON lines from a program, both ways)
      --endpoint-stdin  the first line of stdin names the model server to use
  -h, --help            show this help
  -v, --version         print version

Interactive keys:
  enter                 send (queues while a turn is running)
  ctrl-j / alt-enter    newline
  ctrl-l                clear and redraw the viewport
  ctrl-v                paste an image from the clipboard (also: @image.png)
  esc                   interrupt the current turn
  /detail               retrieve full tool output from the session
  shift-tab             next permission mode
  /                     command palette (/resume switches sessions)
  ctrl-c                clear input; twice on an empty line to exit

Credentials:
  ${me} auth login             save a provider (stored 0600 in your home dir)
  ${me} auth list              show configured providers, keys masked

  Environment variables always override stored values:
    ANTHROPIC_API_KEY  [ANTHROPIC_BASE_URL]
    OPENAI_API_KEY     [OPENAI_BASE_URL]
    ALFA_KEY_<NAME>  [ALFA_BASE_URL_<NAME>]
    ALFA_MODEL
`
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  // ★ The very first thing. Once a warning is printed it can't be taken back, and which
  //   frame it lands on is random — so this channel must be rerouted before anything
  //   starts drawing (see util/warnings.ts)
  captureWarnings()
  // auth has its own set of arguments; split it off first, don't mix it with the main
  // command's parseArgs
  if (argv[0] === "auth") return authSubcommand(argv.slice(1))
  // Same for upgrade. It runs **before any config** — with a broken old install, the first
  // thing the user should be able to do is replace it, not go configure a provider first
  if (argv[0] === "upgrade") return upgradeSubcommand(argv.slice(1))
  // Same for uninstall, and even more so before config: someone who "doesn't want this
  // anymore" shouldn't be made to configure a provider before being allowed to leave. It
  // also has **only** this one entry point — see the header comment of cli/uninstall.ts
  if (argv[0] === "uninstall") return uninstallSubcommand(argv.slice(1))
  if (argv[0] === "host") return hostCommand(argv.slice(1), VERSION)

  let parsed
  try {
    parsed = parseArgs({
      args: withOptionalValues(argv),
      options: {
        report: { type: "string" },
        prompt: { type: "string", short: "p" },
        model: { type: "string", short: "m" },
        cwd: { type: "string", short: "c" },
        thinking: { type: "boolean", default: false },
        effort: { type: "string" },
        reasoning: { type: "boolean", default: false },
        // ⚠ Node's parseArgs does **not support** automatic --no-xxx negation (with no hint
        //   whatsoever; it just reports "Unknown option"). To get --no-color you must
        //   declare a no-color explicitly. If help lists it but it isn't declared, a user
        //   typing it as shown gets an error — this project has been bitten once already.
        "no-color": { type: "boolean", default: false },
        // Same as above: every --no-xxx must be declared explicitly
        "no-mouse": { type: "boolean", default: false },
        "no-markdown": { type: "boolean", default: false },
        plain: { type: "boolean", default: false },
        // Both are long options only: -c is already --cwd, and making a -c mean --continue
        // would trade one letter for a whole class of "I thought it changed directory"
        // accidents
        continue: { type: "boolean", default: false },
        resume: { type: "string" },
        "session-id": { type: "string" },
        "fork-session": { type: "boolean", default: false },
        permission: { type: "string" },
        "permission-mode": { type: "string" },
        trust: { type: "boolean", default: false },
        "append-system-prompt": { type: "string" },
        "max-turns": { type: "string" },
        "input-format": { type: "string" },
        "output-format": { type: "string" },
        "endpoint-stdin": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
      allowPositionals: true,
    })
  } catch (error) {
    process.stderr.write(theme.red(`${(error as Error).message}\n\n`) + usage())
    return 2
  }

  const flags = parsed.values
  if (flags.help) {
    process.stdout.write(usage())
    return 0
  }
  if (flags.version) {
    process.stdout.write(`${VERSION}\n`)
    return 0
  }

  /** A wrong command line stops here: nothing is read, sent or stored */
  const refuse = (why: string): number => {
    process.stderr.write(theme.red(`${why}\n`) + theme.dim(`\n${programName()} --help\n`))
    return 2
  }
  // ★ A stray word is no detail to skip over. `alfa hots probe` used to start a session, and
  //   what the caller piped in, a key included, went to the model as the first message
  if (parsed.positionals.length > 0) return refuse(`Unknown command "${parsed.positionals[0]}".`)
  const inputFormat = flags["input-format"] ?? "text", outputFormat = flags["output-format"] ?? "text"
  if (!["text", "stream-json"].includes(inputFormat)) return refuse(`Unknown input format "${inputFormat}". Try: text, stream-json`)
  if (!["text", "json", "stream-json"].includes(outputFormat)) return refuse(`Unknown output format "${outputFormat}". Try: text, json, stream-json`)
  const driven = inputFormat === "stream-json"
  if (driven && outputFormat !== "stream-json") return refuse("--input-format stream-json needs --output-format stream-json.")
  if (driven && flags.prompt !== undefined) return refuse("--input-format stream-json takes its prompts from stdin, not from -p.")
  const newSession = flags["session-id"], resume = flags.resume, fork = flags["fork-session"] === true
  if (newSession !== undefined && !isUUID(newSession)) return refuse("--session-id must be a UUID.")
  if (fork && !resume && flags.continue !== true) return refuse("--fork-session needs --resume <id> or --continue.")
  if (newSession !== undefined && (resume !== undefined || flags.continue === true) && !fork) return refuse("--session-id with --resume or --continue needs --fork-session.")
  const maxTurns = flags["max-turns"] === undefined ? undefined : Number(flags["max-turns"])
  if (maxTurns !== undefined && !(Number.isSafeInteger(maxTurns) && maxTurns > 0)) return refuse("--max-turns must be a positive number.")

  // Color: an explicit --no-color wins; otherwise go with picocolors' NO_COLOR / TTY check
  if (flags["no-color"] === true) setColorEnabled(false)

  /** CLI flag > config (openSession). The config value is left by the last /permission or shift-tab */
  let startMode: ModeChoice | undefined
  for (const [value, names] of [[flags.permission, MODE_NAMES], [flags["permission-mode"], WIRE_MODES]] as const) {
    if (value === undefined) continue
    startMode = parseMode(value)
    if (!startMode) return refuse(`Unknown permission mode "${value}". Try: ${names.join(", ")}`)
  }
  // Checked here, before any config is read, for the same reason as --permission: a typo
  // must stop the run, not quietly fall back to the provider default and leave the user
  // believing they asked for max
  if (flags.effort !== undefined && flags.effort !== "default" && !isReasoningEffort(flags.effort)) {
    process.stderr.write(theme.red(`Unknown effort level "${flags.effort}".\n`))
    process.stderr.write(theme.dim(`Try: none, ${REASONING_EFFORTS.join(", ")}, default\n`))
    return 2
  }

  const cwd = flags.cwd ? resolve(flags.cwd) : process.cwd()
  const root = findWorkspaceRoot(cwd)
  const lines = driven || flags["endpoint-stdin"] === true ? inputLines(process.stdin, () => { process.stderr.write("A line on stdin was too long and was ignored.\n") }) : undefined
  /** One prompt, whichever way it comes in and whatever form the answer has */
  const oneShot = !driven && (flags.prompt !== undefined || outputFormat !== "text")
  /**
   * Whether we can ask the user something right now.
   *
   * Both ends must be terminals: if stdin isn't, nobody can answer (the `echo … | alfa`
   * path); if stdout isn't, the question can't be seen (output is going to a pipe or a
   * log). Same for -p — its contract is "run once, print, exit", and popping a prompt
   * midway would leave the calling script hanging.
   */
  const canPrompt = (): boolean => !oneShot && !lines && process.stdin.isTTY === true && process.stdout.isTTY === true

  // ── Model ──
  let config: import("../config/config.ts").Config
  let auth
  for (;;) {
    try {
      config = loadConfig()
      auth = loadAuth()
      break
    } catch (error) {
      // ★ A malformed type still gets a safe repair path that doesn't depend on a model.
      // Other config errors don't carry enough information to guess from, so we exit as
      // before; a non-interactive call certainly must not suddenly wait for keyboard input.
      if (error instanceof InvalidProviderTypeError && canPrompt()) {
        if (await repairInvalidProviderType(error)) continue
        return 0
      }
      process.stderr.write(theme.red(`${(error as Error).message}\n`))
      return 1
    }
  }
  // The language must be settled **before any line of copy appears** — including the
  // error messages below. Set the interface language first and then report "no model",
  // so the user doesn't see one line in English followed by one in Chinese
  setInterfaceLanguage(config.language?.interface ?? "auto")
  setTheme(config.appearance?.theme ?? "terminal")

  if (lines && flags["endpoint-stdin"] === true) {
    try {
      const endpoint = readEndpoint((await lines.next()).value ?? undefined, config, flags.model)
      forgetMachineModels()
      config = endpoint.config
      auth = endpoint.auth
      flags.model = endpoint.spec
    } catch (error) {
      process.stderr.write(theme.red(`${describe(error)}\n`))
      process.stdin.destroy()
      return 1
    }
  }
  const ownAuth = flags["endpoint-stdin"] === true ? auth : undefined
  let registry = buildRegistry({ config, auth })
  let spec = flags.model ?? defaultModelSpec({ config, auth })
  /** A person is told the command. A program gets a word it knows: it has a page of its own for this */
  const notConfigured = (why: string, ...more: string[]): number => {
    if (driven || outputFormat !== "text") process.stderr.write(`not_configured: ${why}\n`)
    else process.stderr.write(theme.red(`${why}\n`) + theme.dim(`\n${more.join("\n")}\n`))
    return 1
  }
  /**
   * Nothing is configured.
   *
   * ★ With a terminal, **guide**; only without one, report an error. The first run is the
   *   only moment this program can assume "the user doesn't know anything yet", and
   *   spending it on printing an error is a waste (see cli/onboard.ts). The pipe and -p
   *   paths still exit with one line — there's nobody to ask there, and a script stuck
   *   on a prompt waiting for input is much harder to debug than an error message.
   */
  if (!spec) {
    if (!canPrompt()) return notConfigured("No model configured.", `Run: ${programName()} auth login`)
    const result = await onboard("no-model")
    if (!result.spec) {
      if (!result.hinted) process.stdout.write(manualSetupHint())
      return result.cancelled ? 0 : 1
    }
    // Onboarding just wrote a provider and key to disk, so both must be reloaded — the
    // copy in hand is a snapshot from process start, and a registry built from it
    // doesn't contain the provider we just saved
    spec = result.spec
    config = loadConfig()
    registry = buildRegistry({ config, auth: loadAuth() })
  }

  /**
   * The current model. **A mutable box**, not three variables — same reason as session:
   * `/model` swaps it while the program is running, and the system prompt, every turn's
   * request, the context gauge and compaction — four places — must all follow.
   * If each captured its own copy, only some of them would switch, which shows up as
   * "it says it switched, but the status line still shows the old model".
   *
   * All three must change together: spec is the string for humans (banner, status line,
   * `/context`), ref is what requests use, info is how big the window is and whether it
   * was guessed or looked up.
   */
  let model: { spec: string; ref: ModelRef; info: ModelInfo }
  try {
    // Resolve once up front: missing credentials must be spelled out before the user
    // types anything
    model = { spec, ref: parseModelRef(spec), info: registry.resolve(spec).info }
  } catch (error) {
    if (error instanceof NoCredentialsError || error instanceof UnknownModelError) {
      // A model is configured but there's no key for it — equally "not set up yet", equally
      // worth one round of onboarding. An unrecognized model name gets no onboarding:
      // that's not unconfigured, it's a typo, and the user should see the raw message
      if (error instanceof NoCredentialsError && canPrompt()) {
        const result = await onboard("no-credentials")
        if (result.spec) {
          spec = result.spec
          config = loadConfig()
          registry = buildRegistry({ config, auth: loadAuth() })
          model = { spec, ref: parseModelRef(spec), info: registry.resolve(spec).info }
        } else {
          if (!result.hinted) process.stdout.write(manualSetupHint())
          return result.cancelled ? 0 : 1
        }
      } else {
        return notConfigured(error.message, `Configured providers: ${registry.ids().join(", ") || "(none)"}`, `Add one with: ${programName()} auth login`)
      }
    } else {
      throw error
    }
  }

  let sessionID: string | undefined
  if (resume) {
    sessionID = storedSession(resume)
    if (sessionID === undefined) {
      process.stderr.write(theme.red(`${new UnknownSessionError(resume).message}\n`))
      process.stdin.destroy()
      return 1
    }
  }
  const options: HostOptions = {
    cwd, root, config, registry, model,
    ...(ownAuth ? { auth: ownAuth } : {}),
    ...(startMode ?? {}),
    // A host answers in the terminal's place. Otherwise only a terminal on both ends can show
    // a question and take an answer
    unattended: !driven && !canPrompt(),
    ...(flags.thinking === true ? { thinking: true } : {}),
    ...(flags.effort === undefined ? {} : { effort: isReasoningEffort(flags.effort) ? flags.effort : null }),
    ...(sessionID !== undefined ? { sessionID } : flags.continue === true ? { continueLatest: true } : {}),
    ...(fork ? { fork } : {}),
    ...(newSession !== undefined ? { newSessionID: newSession.toLowerCase() } : {}),
    ...(flags.trust === true ? { trust: "trusted" as const } : {}),
    ...(flags["append-system-prompt"] ? { appendSystemPrompt: flags["append-system-prompt"] } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    title: !oneShot,
    // A -p run is gone before anyone could read a reply
    reachable: !oneShot,
    // Whoever sits in front of it can choose another model there
    openAnyway: canPrompt(),
    ...(flags.report ? { report: flags.report } : {}),
  }

  // ── Driven by another program, or one prompt ──
  let prompt = ""
  if (oneShot) {
    try {
      const piped = lines ? await Array.fromAsync(lines).then((rest) => rest.join("\n")) : await pipedText(process.stdin)
      prompt = [flags.prompt ?? "", piped.trim()].filter((part) => part.length > 0).join("\n\n")
    } catch (error) {
      process.stderr.write(theme.red(`${describe(error)}\n`))
      return 1
    }
    if (prompt.length === 0) return refuse("No prompt: give one with -p, or pipe it in.")
  }
  if (driven || outputFormat !== "text") {
    const driver = new Driver({
      session: { ...options, ...(driven ? { persist: false } : {}) },
      input: driven ? { lines: lines! } : { prompt },
      output: outputFormat === "json" ? new ResultWriter(process.stdout) : new LineWriter(process.stdout, () => leave(0)),
      version: VERSION,
      init: (note) => initCommand(note, { root, receipt: () => {}, reply: () => {} }),
    })
    const leave = (code: number): void => {
      const forced = new Promise<void>((resolve) => { setTimeout(resolve, HANGUP_SHUTDOWN_MS).unref?.() })
      void Promise.race([driver.close(), forced]).finally(() => process.exit(code))
    }
    if (!hangupIgnored()) process.on("SIGHUP", () => leave(129))
    process.on("SIGTERM", () => leave(143))
    process.on("SIGINT", () => leave(130))
    const code = await driver.run()
    // An open stdin would keep the process, and with it the host, waiting
    process.stdin.destroy()
    return code
  }

  // ── The terminal's view of the session ──
  // The .old left by the last self-update on Windows is no longer held by anyone (see
  // update/upgrade.ts)
  sweepParkedBinary()

  const isTTY = process.stdout.isTTY === true && process.stdin.isTTY === true
  // -p / pipe mode gets no live area: output mostly goes to a pipe or log, and cursor
  // control sequences would only pollute it
  /**
   * Filled in by Shell in interactive mode: a resize must re-lay-out the input box at the
   * new width, not redraw it as-is
   */
  let onResize = (): void => {}
  const region = new LiveRegion({
    enabled: !oneShot && isTTY,
    // stdout of a one-shot run is for the answer alone
    ...(oneShot ? { output: process.stderr } : {}),
    onResize: () => onResize(),
  })
  /**
   * Rendering writes straight into the terminal scrollback, redrawing only the unfinished
   * tail line.
   */
  const renderer = new Renderer({
    sink: region,
    width: () => region.width,
    toolOutput: config.appearance?.toolOutput ?? "compact",
    // --reasoning streams the thinking in full for this run; otherwise the saved choice,
    // and interactive defaults to the live tail + receipt. -p stays silent (see Renderer)
    reasoning: flags.reasoning === true ? "full" : oneShot || process.stdout.isTTY !== true ? "off" : (config.appearance?.reasoning ?? "preview"),
    root,
    // Same line of judgment as color: if output goes into a pipe, everything stays raw.
    // Bold and bullets are noise to downstream programs, and stuffing -p output into
    // scripts is a real use
    markdown: flags["no-markdown"] !== true && process.stdout.isTTY === true,
    // Speaker labels are for humans. Output from -p and pipes gets eaten by other
    // programs, and one more `◆ agent` line is one more line of noise downstream must
    // filter
    speakers: !oneShot && process.stdout.isTTY === true,
  })
  /**
   * The live-area end. Filled in by Shell in interactive mode; a no-op in the other modes
   * — so assembling the loop doesn't need to know which mode we're in.
   */
  const ui = {
    preview(_label: string, _text: string): void {},
    clearPreview(): void {},
  }
  /** The UI's busy indicator. Filled in by the shell, for compaction: see compacting */
  let setBusy = (_busy: boolean): void => {}
  /** Holder of stdin in interactive mode. Absent in -p and pipe modes. */
  let keyboard: Keyboard | undefined
  let approvalDraft: ApprovalDraft | undefined
  /**
   * Questions, approvals and settings share one queue; otherwise parallel subagents
   * would fight over the keyboard.
   */
  let modalTail: Promise<unknown> = Promise.resolve()
  const modal = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = modalTail.then(fn, fn)
    modalTail = next.catch(() => {})
    return next
  }
  const permission: HostView["permission"] = (request, signal) => modal(() =>
    confirm(request, {
      draft: approvalDraft,
      // At a line start first: the receipt hangs under the tool's `●` line as its own row
      print: text => { renderer.newlineIfNeeded(); renderer.write(text) },
      ...(keyboard ? { keyboard } : {}),
      ...(oneShot ? { output: process.stderr } : {}),
      region,
      ...(signal ? { signal } : {}),
    }))
  /**
   * Questions get the live card when the live area can draw one, the scrollback otherwise
   * (see cli/ask.ts); the record left behind is the ask tool's own lines either way.
   *
   * Under -p / pipe, keyboard is undefined and ask returns unavailable — that means
   * "there's nobody here to ask", not "the user is ignoring me"; to the model the two mean
   * completely different things.
   */
  const inquire: HostView["ask"] = (question, signal) =>
    modal(() => ask(question, {
      ...(keyboard ? { keyboard } : {}),
      region,
      ...(signal ? { signal } : {}),
    }))
  /**
   * Receipts for user actions go into the transcript; auto's silent allows don't get a
   * receipt of their own.
   */
  const receipt = (line: string): void => renderer.line(line)
  /**
   * Replies go into the same timeline as the model's text. While an interactive slash
   * command runs (asCommand), they hang under its echo instead of as bare lines — see
   * commandLines in render.ts for why.
   */
  let command: { first: boolean } | undefined
  const reply = (text: string): void => {
    const lines = command ? commandLines(text, region.width, command.first) : text.split("\n")
    if (command && lines.length > 0) command.first = false
    for (const line of lines) renderer.line(line)
  }
  /** How a notice looks. Good news nobody needs to look at is dim, like plain facts */
  const noticeLine = ({ tone, mark, text, quiet }: Notice): string => {
    const paint = quiet || tone === "info" ? theme.dim : tone === "good" ? theme.green : tone === "warn" ? theme.yellow : theme.red
    return paint(`  ${mark ? `${mark} ` : ""}${text}`)
  }
  /** Said before the screen is cleared for the banner, and printed below it. See boxed */
  const exposed = readableByOthers()
  let early: Notice[] | undefined = canPrompt() ? exposed ? [{ tone: "warn", mark: "⌁", text: exposed }] : [] : undefined
  const activity = new Activity()
  const compacting = (event: Extract<UIEvent, { type: "compaction.start" | "compaction.end" }>): void => {
    // Mid-turn the turn already holds busy; dropping it here would show an idle box while the
    // turn carries on
    if (!event.midTurn) setBusy(event.type === "compaction.start")
    if (event.type === "compaction.start") return reply(theme.dim(`  ${event.trigger === "auto" ? t.compactingAuto : t.compacting}`))
    if (event.failed !== undefined) {
      // The turn reports its own interruption; a second red line about it says nothing new
      if (event.midTurn && event.failed === "interrupted") return
      return receipt(theme.red(`  ✗ ${t.compactFailed(event.failed)}`))
    }
    // Also say how many messages were kept verbatim. Otherwise "folded 40" reads as "the
    // last few turns are gone too", while the user's next message often continues exactly
    // those turns
    const kept = event.kept ?? 0
    const line = t.compacted(event.folded ?? 0, compactNumber(Math.max(0, event.tokensBefore - event.tokensAfter))) + (kept > 0 ? ` · ${t.compactKept(kept)}` : "")
    receipt(theme.green(`  ⌦ ${line}`))
  }
  const view: HostView = {
    event: (event) => {
      if (event.type === "compaction.start" || event.type === "compaction.end") return compacting(event)
      renderer.handle(event)
      activity.handle(event)
    },
    subagentEvent: (job, event) => {
      if (event.type !== "tool.state" || event.part.state.status !== "completed" || !event.part.state.metadata.diff) return
      renderer.line(uiText(`Subagent ${job}:`, `子代理 ${job}：`, `サブエージェント ${job}：`))
      renderer.handle(event)
    },
    progress: (_callID, tool, text) => {
      if (text === undefined) ui.clearPreview()
      else ui.preview(tool, text)
    },
    permission,
    ask: inquire,
    notice: (one) => { if (early) early.push(one); else receipt(noticeLine(one)) },
    reply: (text, tone) => reply(tone === undefined ? text : (tone === "bad" ? theme.red : tone === "warn" ? theme.yellow : tone === "good" ? theme.green : theme.dim)(text)),
    turnStart: () => renderer.reset(),
    // Which models `/model` lists on tab
    modelsChanged: setModelChoices,
  }

  const answer = new AnswerLast((text) => { renderer.newlineIfNeeded(); renderer.write(`${text}\n`) })
  let host: HostSession
  try {
    host = await openSession(options, oneShot ? { ...view, event: (event) => { if (!answer.take(event)) view.event(event) } } : view)
  } catch (error) {
    if (!(error instanceof SessionInUseError || error instanceof ContextTooSmallError || error instanceof SessionExistsError)) throw error
    process.stderr.write(theme.red(`${error.message}\n`))
    return 1
  }

  let beforeClose = (): void => {}
  let closed: Promise<void> | undefined
  const shutdown = (): Promise<void> => (closed ??= (async () => {
    keyboard?.close()
    await host.close()
    region.close()
    // ★ `/reset`'s deletion **can only happen here** — delete before store.close() and
    //   SQLite's WAL checkpoint on close writes sessions.db right back in place, while the
    //   user thinks they've reset everything (see cli/reset.ts)
    if (pendingReset.length > 0) {
      const outcome = performReset(pendingReset)
      for (const path of outcome.removed) process.stdout.write(theme.dim(`  · ${uiText("removed", "已删除", "削除済み")} ${path}\n`))
      for (const problem of outcome.failed) {
        process.stderr.write(theme.red(`  ✗ ${t.resetFailed(problem.path, problem.why)}\n`))
      }
      process.stdout.write(theme.green(`  ✓ ${t.resetDone}\n`))
    }
  })())

  /**
   * The directories `/reset` picked. Empty = nobody pressed it.
   *
   * For why it's "note it down, delete only on exit", see the star in shutdown()
   */
  let pendingReset: ResetTarget[] = []

  /** The time-boxed shutdown. The store may be held by a turn's unfinished write */
  const shutdownSoon = async (): Promise<void> => {
    const forced = new Promise<void>((resolve) => setTimeout(resolve, HANGUP_SHUTDOWN_MS).unref?.())
    await Promise.race([shutdown(), forced])
  }
  /**
   * SIGTERM, SIGINT and the closed terminal, in every mode. The default action ends only
   * this process: a background job, a subagent's command and the MCP servers all stayed
   * behind, adopted by init, with their ports still taken.
   *
   * ⚠ A listener replaces the default "terminate", so it must exit itself. 128 + signal is
   *   what a shell reports for a killed process.
   */
  const onSignal = (code: number): void => { beforeClose(); void shutdownSoon().finally(() => process.exit(code)) }
  if (!oneShot || !hangupIgnored()) process.on("SIGHUP", () => onSignal(129))
  process.on("SIGTERM", () => onSignal(143))
  process.on("SIGINT", () => onSignal(130))

  // ── One-shot mode ──
  if (oneShot) {
    // The run is over with the last answer, so nothing is compacted behind it
    const queue = new TurnQueue(host, {}, { compactWhenIdle: false })
    const asked = expandOneShot(prompt, { root, receipt, reply })
    queue.submit(await skillTurn(host.skillSet(), asked) ?? { text: asked })
    const result = await queue.drain()
    const text = result.error === undefined && !result.interrupted ? answerText(host.store.listLive(host.session.id)) : ""
    await shutdown()
    if (text.length > 0) await new Promise<void>((resolve) => process.stdout.write(`${redact(text)}\n`, () => resolve()))
    return result.interrupted ? 130 : finished(result) ? 0 : 1
  }

  // ── Interactive mode ──
  setSkillChoices(() => skillCommands(host.skillSet()))
  keyboard = new Keyboard()
  // ★ When the terminal is gone we must leave. Nobody is watching the UI and keypresses
  //   will never come again, and the cost of staying is an orphan process spinning at
  //   full tilt (see watchHangup in keyboard.ts).
  //
  //   Shutdown goes through shutdown() as usual — background jobs and subagents need
  //   killing all the more, or they'll outlive this process. But it **must be time-boxed**:
  //   on this path the store may be held by a turn's unfinished write, and waiting here
  //   indefinitely turns the spin we avoided back into a hung orphan.
  keyboard.onHangup = () => { void shutdownSoon().finally(() => process.exit(0)) }
  const deps: InteractiveDeps = {
    ...host, renderer, region, ui, activity, modal, receipt, reply,
    setBusy: (busy) => setBusy(busy),
    onBusy: (handler) => { setBusy = handler },
    onResize: (handler) => {
      onResize = handler
    },
    notices: { staleSessions: 0 },
    sayEarly: () => {
      for (const one of early?.splice(0) ?? []) receipt(noticeLine(one))
      early = undefined
    },
    reset: (targets) => {
      pendingReset = targets
    },
    setApprovalDraft: value => { approvalDraft = value },
    asCommand: async (run) => {
      const outer = command
      command = { first: true }
      try { return await run() } finally { command = outer }
    },
    // A pipe has no picker. `/resume` therefore takes the newest resumable session other
    // than the one receiving the command; replay stays off so history does not flood the
    // pipe. boxed() replaces this with the interactive picker before any command runs.
    openResume: () => {
      const info = pipedResumeTarget(sessionChoices(deps), deps.session.id)
      if (info) restore(deps, info, { replay: false })
      else reply(theme.dim(`  ${t.resumeCurrent}`))
    },
    onSignal: (before) => { beforeClose = before },
    wantContinue: flags.continue === true,
    askResume: resume === "",
  }
  try {
    // ★ The terminal was gone before we even came up (automation setsid'd the process
    //   away and then closed the pty). In that case we **must not** fall back to reading
    //   line by line: that path reads a dead fd 0, gets EIO on every read and immediately
    //   reads again — another orphan spinning at full tilt, this time without even a UI.
    //   No terminal and no pipe = nobody will ever send anything in again; just leave.
    if (terminalGone()) return 0

    // open() is the real test: when isTTY is true but raw mode can't be obtained (some CI
    // pseudo-terminals), the drawn UI would never receive a keypress — in that case we
    // must fall back to reading line by line
    if (!keyboard.usable || !keyboard.open()) return await piped(deps)
    return await boxed(deps, keyboard)
  } finally {
    await shutdown()
  }
}

/**
 * `-p` prints its answer and nothing else on stdout, once the run is over. What the model says
 * on the way goes to stderr. Which of the two a text is shows only when its message is over:
 * "Let me look at the file" is followed by a tool call.
 */
class AnswerLast {
  private texts: string[] = []

  /** @param aside where text goes that turned out not to be the answer */
  constructor(private readonly aside: (text: string) => void) {}

  /** True = it is about the text of a message, which the view must not print itself */
  take(event: UIEvent): boolean {
    // The reply broke off and starts again
    if (event.type === "message.restart") this.texts = []
    if (event.type === "message.start" || (event.type === "tool.state" && this.texts.length > 0) || (event.type === "message.end" && event.message.error)) {
      for (const text of this.texts.splice(0)) this.aside(text)
    }
    if (event.type !== "part.start" && event.type !== "part.delta" && event.type !== "part.end") return false
    if (event.part.type !== "text") return false
    if (event.type === "part.end" && event.part.text.trim().length > 0) this.texts.push(event.part.text)
    return true
  }
}

/** parseArgs knows options with a value and options without. These two may have one */
function withOptionalValues(argv: string[]): string[] {
  return argv.map((arg, at) => {
    const next = argv[at + 1]
    if (next !== undefined && !next.startsWith("-")) return arg
    return arg === "--resume" ? "--resume=" : arg === "-p" || arg === "--prompt" ? "--prompt=" : arg
  })
}


/**
 * `alfa upgrade [--force]`.
 *
 * The output is deliberately verbose: it's modifying an executable on the user's machine,
 * and every step should be visible — which version was found, which file was downloaded,
 * whether it was verified, where it finally landed. A self-update that only says "done"
 * leaves nothing to investigate when something goes wrong.
 *
 * `/upgrade` inside a session is another entry point to the same thing (see
 * upgradeCommand).
 */
async function upgradeSubcommand(argv: string[]): Promise<number> {
  const force = argv.includes("--force") || argv.includes("-f")
  const out = process.stdout
  out.write(theme.dim(`  current ${VERSION}\n`))

  const progress = quarters()
  const outcome = await upgrade({
    force,
    onProgress: (event) => {
      const line = upgradeLine(event) ?? progress(event)
      if (line) out.write(theme.dim(`  ${line}\n`))
    },
  })

  switch (outcome.status) {
    case "current":
      out.write(theme.green(`  ✓ ${t.upgradeCurrent(outcome.version)}\n`))
      return 0
    case "updated":
      out.write(theme.green(`  ✓ ${outcome.from} → ${outcome.to}\n`))
      out.write(theme.dim(`    ${outcome.path}\n`))
      return 0
    case "blocked":
      process.stderr.write(theme.red(`  ✗ ${outcome.why}\n`))
      return 1
    // Nobody can cancel on the command-line path (no overlay, no signal passed). It's
    // written here so the compiler keeps an eye on this switch — add a status later and
    // this errors immediately
    case "cancelled":
      process.stderr.write(theme.yellow(`  ${t.upgradeCancelled}\n`))
      return 1
  }
}

/**
 * `alfa uninstall [confirm]` — remove alfa from this machine completely, binary included.
 *
 * The two-step flow is exactly like `/reset`: without confirm it only lists. For why it's
 * retyping a command rather than y/N, see the cli/reset.ts file header — a y/N prompt
 * doesn't give the chance for "wait, there's stuff in there I don't want to lose".
 *
 * This **doesn't run into the sessions.db WAL problem**: this path never opened the
 * store at all (it's split off before any session assembly), so deleting directly is
 * clean. The in-session path can't do that, which is one of the reasons there's no
 * `/uninstall`.
 */
async function uninstallSubcommand(argv: string[]): Promise<number> {
  const confirmed = argv.includes("confirm")
  const out = process.stdout
  const scope = uninstallScope(process.cwd())

  if (scope.targets.length === 0) {
    out.write(theme.dim(`  ${t.uninstallNothing}\n`))
    return 0
  }

  if (!confirmed) {
    out.write(theme.bold(`  ${t.uninstallTitle}\n`))
    for (const target of scope.targets) {
      out.write(`    ${theme.bold(target.path)}  ${theme.dim(`${compactNumber(target.bytes)}B`)}\n`)
      out.write(theme.dim(`      ${target.what}\n`))
    }
    // The three weightiest lines each stand on their own, not mixed into the table above —
    // a table gets skimmed, these need to be read
    if (scope.targets.some((target) => target.hasCredentials)) out.write(theme.yellow(`  ! ${t.resetHasKeys}\n`))
    out.write(theme.yellow(`  ! ${t.resetSessions}\n`))
    if (runningFromSource()) out.write(theme.yellow(`  ! ${t.uninstallFromSource}\n`))
    out.write("\n")
    // .alfa/ dirs scattered across repos: give the command, don't scan on their behalf. See
    // item 1 in the cli/uninstall.ts header comment
    out.write(theme.dim(`  ${t.uninstallProjectDirs}\n`))
    out.write(theme.dim(`    ${findProjectDirsCommand(homedir())}\n`))
    if (scope.binaryDir) out.write(theme.dim(`  ${t.uninstallPathNote(scope.binaryDir)}\n`))
    out.write("\n")
    out.write(theme.bold(`  ${t.uninstallConfirm("alfa uninstall confirm")}\n`))
    return 0
  }

  const result = performUninstall(scope.targets)
  for (const path of result.removed) out.write(theme.dim(`  removed ${path}\n`))
  for (const failure of result.failed) {
    process.stderr.write(theme.red(`  ✗ ${t.uninstallFailed(failure.path, failure.why)}\n`))
  }
  if (result.parked) out.write(theme.yellow(`  ! ${t.uninstallParked(result.parked)}\n`))
  out.write(theme.green(`  ✓ ${t.uninstallDone}\n`))
  return result.failed.length > 0 ? 1 : 0
}

async function authSubcommand(argv: string[]): Promise<number> {
  // Auth runs before normal startup, but it is still a user-facing screen. Read only the
  // language preference here; a broken config must not make credential repair impossible.
  try { setInterfaceLanguage(loadConfig().language?.interface ?? "auto") }
  catch { setInterfaceLanguage("auto") }
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        provider: { type: "string" },
        type: { type: "string" },
        "base-url": { type: "string" },
        model: { type: "string" },
        // Same as above: must be declared explicitly; parseArgs doesn't understand
        // --no-verify's negation semantics
        "no-verify": { type: "boolean", default: false },
        "no-color": { type: "boolean", default: false },
      },
      allowPositionals: true,
    })
  } catch (error) {
    process.stderr.write(theme.red(`${(error as Error).message}\n\n`) + authUsage() + "\n")
    return 2
  }
  const values = parsed.values
  if (values["no-color"] === true) setColorEnabled(false)
  return authCommand(parsed.positionals, {
    ...(values.provider ? { provider: values.provider } : {}),
    ...(values.type ? { type: values.type } : {}),
    ...(values["base-url"] ? { baseURL: values["base-url"] } : {}),
    ...(values.model ? { model: values.model } : {}),
    verify: values["no-verify"] !== true,
  })
}
/**
 * If there's a new version, append a line after the banner.
 *
 * ★ Deliberately **not awaited**: the banner is the first thing that should appear at
 *   startup, and this is a network request. By the time it returns the banner is long
 *   drawn, so it's a receipt appended afterwards — a feature that makes every start two
 *   seconds slower just to deliver good news has negative net value.
 *
 * Asks at most once a day (cached in the data directory), and only tells, never installs:
 * when to switch is the user's call. See update/check.ts.
 *
 * ★ This reminder points at `/upgrade`, not `alfa upgrade`: it only appears in an
 *   interactive session, and at that moment this window is what the user has in hand —
 *   ask them to open another terminal to upgrade and most people drop it on the spot. The
 *   command-line name still works; it's in help.
 */
function noticeUpdate(deps: InteractiveDeps): void {
  void checkForUpdate()
    .then((version) => {
      if (!version) return
      deps.notices.update = version
      deps.receipt(theme.yellow(`  ⌁ ${t.updateAvailable(version, "/upgrade")}`))
    })
    .catch(() => {
      // The update check breaking on its own shouldn't leave any trace on the user's screen
    })
}

function banner(deps: InteractiveDeps): void {
  const { renderer } = deps
  const label = (text: string) => theme.dim(`  ${text.padEnd(6)} `)
  const warn = (line: string) => renderer.line(theme.yellow(`  ${line}`))
  const danger = (line: string) => renderer.line(theme.red(`  ${line}`))
  renderer.line(theme.bold(`alfa ${VERSION}`))
  renderer.line(label(t.bannerModel) + theme.dim(deps.spec()))
  // How big the window is should be known before starting work: it decides how long this
  // session can go on, and finding out halfway through that it's only 120k is too late
  const snapshot = deps.meter.snapshot
  renderer.line(
    label(t.bannerWindow) + theme.dim(t.bannerWindowValue(compactNumber(snapshot.limit), compactNumber(snapshot.budget))),
  )
  renderer.line(label(t.bannerCwd) + theme.dim(deps.cwd))
  if (deps.root !== deps.cwd) renderer.line(label(t.bannerRoot) + theme.dim(deps.root))
  renderer.line(label(t.bannerRules) + rulesLine(deps))
  // Falling back to PowerShell / cmd is an **invisible input**: it decides what syntax the
  // model should write and whether every command gets asked about separately, and if not a
  // word of it is on screen, the user just thinks "it's being chatty today"
  const shell = resolveShell()
  if (!shell.posix) warn(t.bannerShellFallback(shell.label))
  // MCP servers defined in the project but not yet approved must be announced at startup —
  // they don't start by default, and if something "configured but not in effect" gets not
  // a word on screen, the user just assumes the config is wrong and goes to edit a file
  // that's perfectly fine
  const waiting = deps.mcpStatuses().filter((one) => one.state === "needs-approval").length
  if (waiting > 0) warn(t.mcpBanner(waiting))
  // ★ Same rule, harder version: a server definition that **can't be read** doesn't even
  //   rank as "not approved" — it never made the list at all. Say nothing on screen and
  //   the user sees "I clearly configured it, yet it's not there" — while `/mcp` would
  //   reply "no MCP servers configured", pushing them to edit a file that's fine.
  const broken = deps.mcpProblems().length
  if (broken > 0) warn(t.mcpBannerProblems(broken))
  // ★ Third time for the same rule: this folder's AGENTS.md is **not in effect**, and
  //   that's the kind of thing a user spends half an hour suspecting they got the format
  //   wrong over. Stored things can be forgotten, what's written on screen can't
  const trustState = deps.trust.state()
  if (trustState !== "trusted") {
    const line = trustState === "checking" ? t.trustBannerChecking : trustState === "concerns" ? t.trustBannerConcerns : t.trustBanner
    if (trustState === "concerns") danger(line)
    else warn(line)
  }
  // ★ The same rule at its strongest: the classifier switch is saved, and with it off auto
  //   runs everything unscored. Shown in every mode, since Shift-Tab is one key from auto
  if (!deps.models.classifierEnabled()) danger(t.classifierOffBanner)
  if (deps.gate.permissionMode === "bypass") danger(t.bypassBanner)
  if (renewPermissionMode()) warn(t.modeRenewed)
  // Remembered allows must be announced at startup. They make some tool calls **stop
  // asking you**, which is exactly "invisible automation" — who approved it last time, and
  // what, is forgotten within a week
  // ★ Same rule, same reason: agentflow is **persisted** too. Someone who doesn't remember
  //   turning it on sees "why did it suddenly dispatch sixteen people", and those sixteen
  //   cost money
  const flow = deps.agentflow()
  if (flow !== false) warn(t.agentflowBanner(flow, deps.flowTotal()))
  const remembered = deps.gate.listApproved().length
  if (remembered > 0) {
    renderer.line(theme.dim(`  ${t.bannerRemembered(remembered)} · /permission`))
  }
  deps.sayEarly()
  renderer.line("")
}

/**
 * The most instruction files the banner names. Beyond that, just a count — this line gets
 * a glance
 */
const RULES_SHOWN = 2

/**
 * "Which conventions this session starts work with".
 *
 * ── Why it's worth a line ──
 * AGENTS.md is an **invisible input**: it goes into the system prompt and changes every
 * reply, yet not a word of it is on screen. With two repos open at once, questions like
 * "why is it suddenly asking me to indent with tabs" can only be answered by this line.
 *
 * ── Even more important to say when there are none ──
 * Left empty, "this project has no instruction file yet" and "it does, it just didn't
 * tell you" look exactly the same. And the former can be fixed on the spot, so this is
 * the only "here's something you can do" on the whole banner.
 */
function rulesLine(deps: InteractiveDeps): string {
  const files = discoverInstructions({ cwd: deps.cwd, root: deps.root })
  const names = files.slice(0, RULES_SHOWN).map((file) => shortPath(file.path, deps.root))
  if (files.length > RULES_SHOWN) names.push(t.rulesMore(files.length - RULES_SHOWN))
  // Notes and instruction files are two halves of the same thing (see prompt/memory.ts),
  // so they're reported on the same line. The model writes them itself, which is all the
  // more reason to let the user know how many are riding along with every reply
  const memos = discoverMemories(deps.root).memos.length
  if (memos > 0) names.push(t.rulesMemos(memos))
  const body = names.length === 0 ? t.rulesNone : names.join(", ")
  // Only check whether the project's own one exists. The global one (in ~/.config) comes
  // with every repo and can't answer "how does this repo work" — let it suppress the hint
  // and the hint never appears
  const project = files.some((file) => file.scope === "project")
  return theme.dim(project ? body : `${body} ${t.rulesInitHint}`)
}

/**
 * Inside the workspace, write relative paths; outside, fold home into `~`. One banner line
 * can't hold an absolute path
 */
function shortPath(path: string, root: string): string {
  const rel = relative(root, path)
  return rel.length > 0 && !rel.startsWith("..") ? rel : homePath(path)
}

/**
 * The single-column terminal host. Model, context and working directory stay below the
 * input box; pickers share the keyboard stack.
 */
async function boxed(deps: InteractiveDeps, keyboard: Keyboard): Promise<number> {
  // By now the raw keyboard is really open, so -p / pipes can't be hit by mistake. First
  // clear the viewport left by earlier commands, then draw the α shared with the website;
  // scrollback is kept, so you can still scroll up when needed.
  clearInteractiveViewport(deps.region)
  for (const line of brandMark()) deps.renderer.line(theme.green(line))
  deps.renderer.line("")
  if (deps.trust.needsChoice()) {
    if (deps.trust.empty()) {
      // An empty directory has no project material that could influence the model, so
      // just remember we've been here; if files are added later, /trust off or check can
      // still take it back. This special case spares every newly created directory from
      // passing through an empty gate first.
      deps.trust.remember("trusted")
    } else {
      try {
        deps.trust.remember(await firstFolderReview(terminalForm(keyboard, deps.region), deps.root))
      } catch (error) {
        if (error instanceof InputCancelled) return 0
        throw error
      }
    }
  }
  // A red light left from the last exit can't live only in config and the banner. The
  // main agent needs the same verdict too, so it can answer the user's follow-up
  // questions and help delete harmful content; trustConcernNote adds the envelope in one
  // place.
  if (deps.trust.state() === "concerns") {
    deps.noteToModel(trustConcernNote(deps.trust.concern() ?? ""))
  }
  deps.settleContext()
  banner(deps)
  const sandboxNotice = sandboxStartupMessage({ preference: deps.access.sandboxEnabled, active: deps.access.sandboxActive, backend: sandboxBackend(), blocked: bwrapBlocked() })
  if (sandboxNotice) deps.reply(sandboxNotice)
  noticeUpdate(deps)
  // "Take a look first" isn't finished — either just chosen on the opening card, or cut
  // off halfway last time. Finish it in the background; when the verdict is back it will
  // say so itself (see finishTrustReview)
  if (deps.trust.state() === "checking" && !deps.trust.running()) void deps.trust.check()
  trimHistory()
  const editor = new Editor(loadHistory())

  let done = () => {}
  const exited = new Promise<void>((resolve) => {
    done = resolve
  })

  let toolOutput = loadConfig().appearance?.toolOutput ?? "compact"
  let animation = loadConfig().appearance?.animation ?? "on"
  let reasoningDisplay = loadConfig().appearance?.reasoning ?? "preview"
  const files = new FileIndex(deps.root)
  const tips = new Tips()
  // Counted once: a store query per paint would be a query per keystroke, and the answer
  // only changes when /history-clean runs (which says what it removed anyway)
  try {
    deps.notices.staleSessions = deps.store.staleHistory(Date.now() - CLEAN_HISTORY_DAYS * 86_400_000, [deps.session.id]).sessions
  } catch {
    // A tip is not worth failing startup over
  }
  /**
   * The footer's cache figure: `/cache-hit`'s actual hit rate for this session's task
   * requests on the model the footer names. Memoized on the ledger's request count — the
   * footer is read every animation frame, the figure changes once per request.
   */
  let cacheMemo: { key: string; value: number | null | undefined } | undefined
  const footerCache = (): number | null | undefined => {
    const snapshot = deps.diagnostics()
    const key = `${snapshot.totalRequests}|${deps.session.id}|${deps.spec()}`
    if (cacheMemo?.key === key) return cacheMemo.value
    const entries = snapshot.entries.filter(entry => {
      const execution = entry.usage.execution
      return (execution?.requestKind === "main" || execution?.requestKind === "subagent") &&
        (execution.rootSessionId ?? execution.sessionId) === deps.session.id &&
        `${entry.usage.model.providerID}/${entry.usage.model.modelID}` === deps.spec()
    })
    const records = entries.flatMap(entry => entry.usage.cache ? [entry.usage.cache] : [])
    const value = entries.length === 0 ? undefined : aggregateCacheDiagnostics(records).comparison.hitRate
    cacheMemo = { key, value }
    return value
  }
  const shell = new Shell({
    footer: (width) => {
      const snapshot = deps.meter.snapshot
      return footerLines({
        path: deps.workspace.path, spec: deps.spec(), ratio: snapshot.ratio, estimated: snapshot.estimated,
        cache: footerCache(), speed: deps.activity.speed(), spent: snapshot.spent.total, thinking: deps.thinking(), effort: deps.effort(),
      }, width)
    },
    activity: deps.activity,
    animate: () => animation === "on",
    thinkingPreview: () => reasoningDisplay === "preview",
    pinned: (width, max) => pinnedRows({ plan: deps.plan.items, agents: deps.agents(), jobs: deps.jobs() }, width, max),
    placeholder: () => tips.current({
      ratio: deps.meter.snapshot.ratio, update: deps.notices.update, mode: deps.gate.permissionMode,
      staleSessions: deps.notices.staleSessions,
    }),
    region: deps.region,
    keyboard,
    editor,
    files: query => files.search(query),
    concern: () => deps.trust.state() === "concerns",
    pasteImage: async () => {
      const saved = await saveClipboardImage(join(dataDir(), "clipboard"))
      if ("path" in saved) return `@${displayPath(saved.path)} `
      throw new Error(saved.error === "no-image" ? t.clipboardNoImage : t.clipboardUnsupported(saved.hint))
    },
    pasteText: (text) => saveDataImages(text, join(dataDir(), "clipboard")),
    // The launch tip is gone for good once anything is sent (see cli/tips.ts)
    onSubmit: (text) => { tips.dismiss(); queue.submit({ text }) },
    onSubmitBusy: (text) => {
      // Settings-only commands are handled on the spot even mid-turn. See isLiveCommand
      if (isLiveCommand(text)) {
        // The trailing blank keeps the answer, which resumes streaming right after, from
        // reading as the block's last line
        void command(text.trim()).finally(() => deps.renderer.line(""))
        return "handled"
      }
      // Other slash commands act on **this session** (switch session, fold history, switch
      // model); they're not words for the model. Mid-turn they would pull the ground out from
      // under it, so they queue
      if (text.trim().startsWith("/") || !queue.steer({ text })) return false
      appendHistory(text)
      for (const line of userLines(text, deps.region.active ? deps.region.width : undefined)) deps.renderer.line(line)
      return true
    },
    onCancel: () => deps.interrupt(),
    onExit: done,
    mode: () => deps.gate.permissionMode,
    unreviewed: () => !deps.models.classifierEnabled(),
    setMode: (mode) => deps.setMode(mode),
  })
  deps.trust.onChange(() => shell.paint())
  // Subagent steps and process exits arrive in bursts (a wave of agents all streaming);
  // coalesce them into one frame, and skip entirely while the animation timer is already
  // repainting several times a second
  let liveTimer: ReturnType<typeof setTimeout> | undefined
  deps.onLiveChange(() => {
    if (liveTimer) return
    liveTimer = setTimeout(() => { liveTimer = undefined; shell.paint() }, 100)
    liveTimer.unref?.()
  })

  deps.choose = async (label, choices, initial) => {
    try {
      return await deps.modal(() => {
        const input = terminalForm(keyboard, deps.region)
        deps.onResize(() => input.repaint?.())
        return input.choose!(label, choices, initial, { receipt: false })
      })
    } catch (error) {
      if (error instanceof InputCancelled) return undefined
      throw error
    } finally { deps.onResize(() => shell.paint()); shell.paint() }
  }
  deps.draft = (text) => { if (editor.text.length === 0) { editor.setText(text); shell.paint() } }
  deps.openDebugger = async () => {
    try {
      const input = terminalForm(keyboard, deps.region)
      const form: Form = {
        ...input,
        ask: (label, secret) => deps.modal(() => input.ask(label, secret)),
        choose: (label, choices, initial, options) => deps.modal(() => input.choose!(label, choices, initial, options)),
      }
      deps.onResize(() => form.repaint?.())
      await debuggerMenu(form, deps.diagnostics)
    } catch (error) { if (!(error instanceof InputCancelled)) deps.reply(describe(error)) }
    finally { deps.onResize(() => shell.paint()); shell.paint() }
  }
  deps.openSettings = async (page) => {
    try {
      const input = terminalForm(keyboard, deps.region)
      // ★ Hold the queue only while waiting for user input; the check command requests
      //   approval again, so holding the lock for the whole settings session would
      //   deadlock itself.
      const form: Form = {
        ...input,
        ask: (label, secret) => deps.modal(() => input.ask(label, secret)),
        choose: (label, choices, initial, options) => deps.modal(() => input.choose!(label, choices, initial, options)),
      }
      deps.onResize(() => form.repaint?.())
      await settings(form, {
          command: text => slashCommand(text, deps, done),
          reload: () => deps.models.reload(),
          // ⚠ Must remember, the same as `/model <spec>`. Bare `/model` opens this screen,
          //   so it is where most switches happen; it once passed remember=false, and the
          //   pick silently reverted on the next launch with nothing on screen to say so
          switch: async spec => {
            const failure = await deps.models.switch(spec)
            if (!failure) deps.settleContext()
            return failure
          },
          rememberBlockedBy: () => deps.models.rememberBlockedBy(),
          setClassifier: spec => deps.models.setClassifier(spec),
          setClassifierEnabled: on => deps.models.setClassifierEnabled(on),
          startInBypass: () => rememberPermission("bypass"),
          models: () => deps.models.choices(),
          setLimit: limit => deps.models.setLimit(limit),
          state: () => ({ sandbox: deps.access.sandboxEnabled, limit: deps.models.limit(), model: deps.spec(), classifier: deps.models.classifier(), classifierOff: !deps.models.classifierEnabled(), permission: deps.gate.permissionMode, trust: deps.trust.state(), interface: deps.language.interface, reply: deps.language.reply, check: deps.check.enabled(), thinking: deps.thinking(), effort: deps.effort(), agentflow: deps.agentflow(), autoCompact: deps.autoCompact(), theme: currentTheme(), toolOutput, animation, reasoning: reasoningDisplay }),
          appearance: (key, value) => {
            const config = loadConfig()
            config.appearance = { ...config.appearance, [key]: value }
            saveConfig(config)
            if (key === "theme") setTheme(value as ThemeName)
            else if (key === "animation") { animation = value as "on" | "off"; shell.refreshAnimation() }
            else if (key === "reasoning") { reasoningDisplay = value as "off" | "preview" | "full"; deps.renderer.setReasoning(reasoningDisplay) }
            else { toolOutput = value as "compact" | "expanded"; deps.renderer.setToolOutput(toolOutput) }
          },
          access: {
            list: () => deps.access.list(),
            add: (path, mode, persistent) => {
              if (!isAbsolute(path)) throw new Error(uiText("Use an absolute directory path", "请输入绝对目录路径", "絶対パスのディレクトリを指定してください"))
              deps.access.add(path, mode, persistent)
            },
            revoke: async path => {
              deps.interrupt(); deps.stopAgents(); await killAllJobs(); deps.access.revoke(path)
            },
          },
        }, page)
    } catch (error) { if (!(error instanceof InputCancelled)) deps.reply(describe(error)) }
    finally { deps.onResize(() => shell.paint()); shell.paint() }
  }
  deps.setApprovalDraft({ editor, restore: () => shell.paint() })
  deps.onBusy((busy) => shell.setBusy(busy))
  deps.ui.preview = (label, text) => shell.setPreview(label, text)
  deps.ui.clearPreview = () => shell.clearPreview()
  deps.onResize(() => shell.paint())
  /**
   * The picker is drawn in the live area, where the input box is drawn too — after
   * picking, the input box must redraw once to cover it back.
   *
   * Not awaited here: slash commands are synchronous, while picking is a process that
   * waits on keypresses. Suspend the whole pump to wait for it and every message queued
   * behind gets stuck.
   */
  deps.openResume = () => {
    void pickSession({ sessions: sessionChoices(deps), keyboard, region: deps.region, currentID: deps.session.id }).then(
      (info) => {
        if (info && info.id !== deps.session.id) restore(deps, info)
        else if (info) deps.renderer.line(theme.dim(`  ⏎ ${t.resumeCurrent}`))
        shell.paint()
      },
    )
  }


  const echo = (text: string) => {
    for (const line of userLines(text, deps.region.width)) deps.renderer.line(line)
  }
  /**
   * Echo a slash command as typed, then run it with its replies hung under that echo. A
   * command that throws says so inside its own block and counts as handled — thrown out
   * to pump, the error landed below the block and ended the loop, stranding whatever was
   * queued behind it until the next wake.
   */
  const command = (text: string): Promise<SlashOutcome> => {
    echo(text)
    return deps.asCommand(() => slashCommand(text, deps, done).catch((error): SlashOutcome => {
      deps.reply(describe(error))
      return true
    }))
  }

  /**
   * Pressing enter while a turn runs doesn't interrupt: a plain message slips into the
   * running turn (onSubmitBusy), a slash command waits in the shell's own queue and is
   * taken from there. An afterthought shouldn't force the user to wait before they can type.
   */
  const queue = new TurnQueue(deps, {
    take: () => {
      const text = shell.takeQueued()
      return text === undefined ? undefined : { text }
    },
    prepare: async (item) => {
      appendHistory(item.text)
      // A line starting with `/` is echoed before it runs, so what it prints lands under it;
      // anything else is echoed as the message it turns out to be. A path like `/Users/…` or
      // an unknown command takes the first branch and still goes to the model — the echo is
      // the same one either way
      const slash = item.text.trim().startsWith("/")
      const outcome = slash ? await command(item.text) : await slashCommand(item.text, deps, done)
      if (!slash && outcome !== true) echo(item.text)
      return expanded(item, outcome)
    },
    start: () => shell.setBusy(true),
    end: () => {
      const summary = deps.activity.end()
      shell.setBusy(false)
      if (summary) deps.renderer.line(theme.dim(`  ✻ ${turnReceipt(summary)}`))
      deps.renderer.line("")
    },
    settled: () => void files.refresh().then(() => shell.paint()),
    failed: (error) => {
      shell.setBusy(false)
      deps.reply(describe(error))
    },
  })

  deps.onSignal(() => shell.stop())
  shell.start()
  void files.refresh().then(() => shell.paint())
  if (deps.continued) restore(deps, deps.continued)
  else if (deps.wantContinue) deps.renderer.line(theme.dim(`  ${t.continueNone}`))
  // The picker and the input box fight over the same live area, so let the shell draw
  // first and then call it — the other order would have the input box cover the list
  // immediately
  if (deps.askResume) resumeCommand(deps)
  try { await exited } finally { shell.stop() }
  return 0
}

/**
 * No terminal (pipe / CI): read line by line, one line per turn.
 *
 * This path must stay. `echo "fix the test" | alfa` and stuffing it into scripts are real
 * uses, and the input-box setup can't draw a single character without a TTY.
 */
async function piped(deps: InteractiveDeps): Promise<number> {
  banner(deps)
  const sandboxNotice = sandboxStartupMessage({ preference: deps.access.sandboxEnabled, active: deps.access.sandboxActive, backend: sandboxBackend(), blocked: bwrapBlocked() })
  if (sandboxNotice) deps.reply(sandboxNotice)
  noticeUpdate(deps)
  // ★ On this path the trust re-check is **not** re-run automatically. This is the
  //   fallback for when "the keyboard can't be obtained" (CI pseudo-terminals, pipes), and
  //   kicking off a model call on its own in a process nobody is watching is exactly the
  //   kind of invisible automation this program avoids everywhere. Wait until the next
  //   time they open the interactive UI, or type `/trust check` themselves.

  // Nobody can pick in a pipe, but the intent "continue from last time" is clear — fall
  // back to the most recent session, and say so. Quietly starting a new one would make
  // the script author think the history was lost.
  const resumed = deps.continued ?? (deps.askResume ? deps.store.latestSession(deps.cwd) : undefined)
  // No replay: output on this path mostly goes into a pipe or log, and spitting out the
  // whole history again is pollution
  if (resumed) restore(deps, resumed, { replay: false })
  else if (deps.askResume || deps.wantContinue) deps.renderer.line(theme.dim(`  ${t.continueNone}`))
  let stop = false
  const exit = () => {
    stop = true
  }
  const queue = new TurnQueue(deps, {
    prepare: async (item) => {
      return expanded(item, await slashCommand(item.text, deps, exit))
    },
    end: () => deps.renderer.line(""),
    failed: (error) => deps.reply(describe(error)),
  })
  for await (const line of inputLines(process.stdin)) {
    const text = line.trim()
    if (text.length === 0) continue
    // A pipe has no echo, so print the question ourselves; otherwise the output holds only
    // answers with no way to tell what they're answering
    for (const line of userLines(text, deps.region.active ? deps.region.width : undefined)) deps.renderer.line(line)
    queue.submit({ text })
    await queue.drain()
    if (stop) break
  }
  return 0
}

function describe(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error))
}

/**
 * An uncaught exception prints just one line; the SDK's stack trace isn't thrown at the
 * user — that's both scary and uninformative. For the real stack, set ALFA_DEBUG=1 and
 * look in the log.
 */
export async function run(argv?: string[]): Promise<number> {
  try {
    return await main(argv)
  } catch (error) {
    process.stderr.write(theme.red(`${programName()}: ${describe(error)}\n`))
    return 1
  }
}

// Both a library and an executable entry point.
// import.meta.main is true only when **this file itself is the entry** — false when
// imported by the shim in bin/, so it doesn't run twice. bun build --compile honors this
// check too.
if (import.meta.main) {
  process.exitCode = await run()
}
