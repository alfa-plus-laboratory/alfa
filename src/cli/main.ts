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
 * file holds the flags, the onboarding, the terminal's view of the session and the slash
 * commands.
 *
 * ── Must drain before exiting ──
 * See agent/runner.ts. Exit without waiting for cleanup and the child processes bash
 * started get adopted by init and keep running.
 */
import { debuggerMenu, renderCacheOverview } from "./debugger.ts"
import { redact } from "../util/redact.ts"
import { settings } from "./settings.ts"
import { terminalForm, type Choice, type Form } from "./form.ts"
import { InputCancelled } from "./secret-input.ts"
import { bwrapBlocked, sandboxBackend, sandboxStatus } from "../security/sandbox.ts"
import { sandboxMessage, sandboxStartupMessage } from "./sandbox-message.ts"
import { existsSync, statSync } from "node:fs"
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
import { upgrade, sweepParkedBinary, type UpgradeEvent } from "../update/upgrade.ts"
import { checkForUpdate } from "../update/check.ts"
import { performReset, resetScope, type ResetTarget } from "./reset.ts"
import {
  FLOW_WINDOW,
  FLOW_WINDOW_MAX,
  FLOW_WINDOW_MIN,
  isFlowWindow,
  MAX_AGENT_JOBS,
} from "../agent/flow.ts"
import { loadConfig, saveConfig, rememberLanguage, InvalidProviderTypeError } from "../config/config.ts"
import {
  isLanguageChoice,
  LANGUAGE_CHOICES,
  languageLabel,
  setInterfaceLanguage,
  t,
  uiText,
} from "../i18n/index.ts"
import { loadAuth } from "../config/auth.ts"
import { authCommand, authUsage } from "./auth.ts"
import { parseModelRef } from "../llm/registry.ts"
import { isReasoningEffort, NoCredentialsError, REASONING_EFFORTS, UnknownModelError, type ModelInfo, type ModelRef, type ReasoningEffort } from "../llm/types.ts"
import { discoverInstructions } from "../prompt/instructions.ts"
import { clearSession, compactSession, resumeSession, type SwitchResult } from "../host/actions.ts"
import { forgetMachineModels, readEndpoint } from "../host/endpoint.ts"
import { inputLines, pipedText } from "../host/input.ts"
import { hostCommand, storedSession } from "../host/ops.ts"
import { TurnQueue } from "../host/queue.ts"
import { openSession } from "../host/session.ts"
import { skillCommands, skillTurn } from "../host/skill-command.ts"
import { Driver, LineWriter, ResultWriter } from "../host/stdio.ts"
import { isUUID } from "../host/stream-json.ts"
import { ContextTooSmallError, finished, SessionExistsError, SessionInUseError, UnknownSessionError, type HostOptions, type HostSession, type HostView, type Notice, type NoteTone, type TurnInput } from "../host/types.ts"
import { trustConcernNote, trustSummary } from "../host/trust.ts"
import { firstFolderReview } from "./trust.ts"
import { discoverMemories } from "../prompt/memory.ts"
import { AGENTS_FILE, initPrompt, initScaffold } from "../prompt/init.ts"
import { forgetApprovals } from "../permission/approvals.ts"
import { modeInfo, MODE_NAMES, MODES, normalizeMode, parseMode, WIRE_MODES, type ModeChoice, type PermissionMode } from "../permission/mode.ts"
import { type SessionInfo } from "../session/store.ts"
import type { ToolPart } from "../session/schema.ts"
import { killAll as killAllJobs } from "../tool/bash/jobs.ts"
import { ask } from "./ask.ts"
import { PRODUCT, programName } from "../env/program.ts"
import { findProjectDirsCommand, performUninstall, runningFromSource, uninstallScope } from "./uninstall.ts"
import { findWorkspaceRoot, homePath } from "../fs/workspace.ts"
import { dataDir } from "../util/xdg.ts"
import { captureWarnings } from "../util/warnings.ts"
import { confirm, type ApprovalDraft } from "./confirm.ts"
import { renderContextReport, renderCacheMetrics } from "./context.ts"
import { Editor } from "./editor.ts"
import { appendHistory, loadHistory, trimHistory } from "./history.ts"
import { Keyboard, terminalGone } from "./keyboard.ts"
import { LiveRegion } from "./live.ts"
import { FileIndex } from "./mentions.ts"
import { displayPath, saveClipboardImage, saveDataImages } from "../host/attachments.ts"
import { pickSession } from "./picker.ts"
import { compact as compactNumber } from "../util/format.ts"
import { commandLines, Renderer, userLines, toolDetails } from "./render.ts"
import { replay } from "./replay.ts"
import { rewindCommand } from "./rewind.ts"
import { relativeTime } from "./sessions.ts"
import { Shell } from "./shell.ts"
import { Activity, turnReceipt } from "./activity.ts"
import { footerLines } from "./footer.ts"
import { pinnedRows } from "./pinned.ts"
import { Tips } from "./tips.ts"
import { aggregateCacheDiagnostics } from "../llm/cache/index.ts"
import { displayWidth, padToWidth } from "./width.ts"
import { brandMark, clearInteractiveViewport } from "./brand.ts"
import { terminalText } from "./terminal-text.ts"
import { setColorEnabled, theme, setTheme, currentTheme, type ThemeName } from "./theme.ts"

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
  shift-tab             permission mode (confirm / default / auto)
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
    if (!canPrompt()) {
      process.stderr.write(theme.red("No model configured.\n"))
      process.stderr.write(theme.dim(`\nRun: ${programName()} auth login\n`))
      return 1
    }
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
        process.stderr.write(theme.red(`${error.message}\n`))
        process.stderr.write(theme.dim(`\nConfigured providers: ${registry.ids().join(", ") || "(none)"}\n`))
        process.stderr.write(theme.dim(`Add one with: ${programName()} auth login\n`))
        return 1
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
  const receipt = (line: string, _tone: NoteTone, _text: string): void => renderer.line(line)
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
  const activity = new Activity()
  const compacting = (event: Extract<UIEvent, { type: "compaction.start" | "compaction.end" }>): void => {
    // Mid-turn the turn already holds busy; dropping it here would show an idle box while the
    // turn carries on
    if (!event.midTurn) setBusy(event.type === "compaction.start")
    if (event.type === "compaction.start") return reply(theme.dim(`  ${event.trigger === "auto" ? t.compactingAuto : t.compacting}`))
    if (event.failed !== undefined) {
      // The turn reports its own interruption; a second red line about it says nothing new
      if (event.midTurn && event.failed === "interrupted") return
      const why = t.compactFailed(event.failed)
      return receipt(theme.red(`  ✗ ${why}`), "bad", why)
    }
    // Also say how many messages were kept verbatim. Otherwise "folded 40" reads as "the
    // last few turns are gone too", while the user's next message often continues exactly
    // those turns
    const kept = event.kept ?? 0
    const line = t.compacted(event.folded ?? 0, compactNumber(Math.max(0, event.tokensBefore - event.tokensAfter))) + (kept > 0 ? ` · ${t.compactKept(kept)}` : "")
    receipt(theme.green(`  ⌦ ${line}`), "good", line)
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
    notice: (one) => receipt(noticeLine(one), one.tone, one.text),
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
   * SIGTERM and SIGINT, in every mode. The default action ends only this process: a
   * background job, a subagent's command and the MCP servers all stayed behind, adopted by
   * init, with their ports still taken.
   *
   * ⚠ A listener replaces the default "terminate", so it must exit itself. 128 + signal is
   *   what a shell reports for a killed process. SIGHUP is left alone: a handler would
   *   undo `nohup`.
   */
  const onSignal = (code: number): void => { beforeClose(); void shutdownSoon().finally(() => process.exit(code)) }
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
 * Turn one progress step into a line of text.
 *
 * The wording belongs to the UI, not to update/upgrade.ts — it's the same upgrade code,
 * but on the command-line path the interface language hasn't been resolved yet (always
 * the English catalog), while on the in-session path the user may have the Chinese UI on.
 * Events are emitted there and words translated here, so the two paths don't end up one
 * in Chinese and one in English.
 */
function upgradeLine(event: UpgradeEvent): string | undefined {
  switch (event.phase) {
    case "checking":
      return t.upgradeChecking
    case "downloading":
      return t.upgradeDownloading(event.tag, event.asset)
    case "verifying":
      return t.upgradeVerifying
    case "installing":
      return t.upgradeInstalling
    // On the line-by-line output path there's no progress bar to draw, and writing a line
    // every 120ms floods the screen. Leave it to quarters() to report at a few marks
    case "progress":
      return undefined
  }
}

/**
 * Download progress without an overlay: one line per quarter.
 *
 * You can't draw a progress bar in line-by-line output, but **reporting nothing at all**
 * brings back the problem the user complained about ("if I don't look closely I can't
 * even tell it's downloading"). Four marks is the amount that shows it's moving without
 * flooding the screen. If the total size isn't available, report nothing — a number with
 * no denominator means nothing.
 */
function quarters(): (event: UpgradeEvent) => string | undefined {
  let reported = 0
  return (event) => {
    if (event.phase !== "progress" || !event.total) return undefined
    const step = Math.floor((event.received / event.total) * 4)
    if (step <= reported || step > 4) return undefined
    reported = step
    return `${step * 25}%`
  }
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
/** What the slash commands and the screens work on: the session, and this terminal */
interface InteractiveDeps extends HostSession {
  setApprovalDraft(value: ApprovalDraft): void
  modal<T>(fn: () => Promise<T>): Promise<T>
  renderer: Renderer
  region: LiveRegion
  /**
   * The UI's busy indicator, for what isn't a turn but takes as long: compaction, a check,
   * an upgrade. The keyboard still takes input, but new messages queue rather than land in a
   * history that's being folded.
   */
  setBusy(busy: boolean): void
  onBusy(handler: (busy: boolean) => void): void
  ui: {
    preview(label: string, text: string): void
    clearPreview(): void
  }
  /** The main agent's phase, turn clock and writing speed (cli/activity.ts) */
  activity: Activity
  /** Facts found once at startup that only the tips read */
  notices: { update?: string; staleSessions: number }
  onResize(handler: () => void): void
  /**
   * `/reset` chose the directories to delete. **Only registers them** — the actual deletion
   * runs after cleanup (see the star in shutdown()). After registering, the caller is
   * responsible for exiting
   */
  reset(targets: ResetTarget[]): void
  /**
   * Where receipts currently go. Follows along after onReceipt swaps it — don't pull it
   * out and keep it
   */
  receipt(line: string, tone: NoteTone, text: string): void
  /**
   * Where slash-command replies are written: the scrollback, via renderer.line — hung
   * under the command's echo while asCommand is running one.
   */
  reply(text: string): void
  /**
   * Run a slash command whose echo has just been printed; every reply until it settles
   * goes under that echo. Only the interactive shell uses it: the pipe path keeps bare
   * lines, since whatever reads that stdout has no use for the elbow.
   */
  asCommand<T>(run: () => Promise<T>): Promise<T>
  /** Run this before the shutdown a signal starts: the input box restores the terminal */
  onSignal(before: () => void): void
  /**
   * The user asked for `--continue`. Kept separate from continued: asked for but none here
   * must be called out
   */
  wantContinue: boolean
  /** `--resume`: after assembly, first ask which session to resume */
  askResume: boolean
  /**
   * Resume through the host's available interaction. boxed() swaps in the picker drawn in
   * the live area; a pipe has no picker, so it resumes the newest other session directly.
   */
  openResume(): void
  /**
   * Open the settings screen. **Only boxed() can build it** (it needs arrow keys) —
   * undefined in pipes, where commands are still typed one by one (see settingCommand).
   */
  openDebugger?(): Promise<void>
  /** Let the user pick from a list in the live area; undefined = they backed out. Only boxed() has it */
  choose?(label: string, choices: Choice[], initial?: string): Promise<string | undefined>
  /** Put text into the input box, unless something is being written there */
  draft?(text: string): void
  openSettings?(page?: string): Promise<void>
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
      const line = t.updateAvailable(version, "/upgrade")
      deps.receipt(theme.yellow(`  ⌁ ${line}`), "warn", line)
    })
    .catch(() => {
      // The update check breaking on its own shouldn't leave any trace on the user's screen
    })
}

function banner(deps: InteractiveDeps): void {
  const { renderer } = deps
  const label = (text: string) => theme.dim(`  ${text.padEnd(6)} `)
  /**
   * ★ The **warnings** on the banner go through receipt, not renderer.line.
   *
   * They are the "the user must see this" lines — the active auto mode, agentflow being
   * on, unapproved MCP, an untrusted folder — and every one of them carries the same
   * reason: "stored things can be forgotten, what's written on screen can't". receipt is
   * the channel for that kind of line: today it is renderer.line underneath, and if a host
   * ever routes receipts somewhere more prominent (onReceipt), these follow with it.
   *
   * The **facts** above (version, model, window, cwd, rules) still go through
   * renderer.line: they're an opening introduction, not "you need to know this is in
   * effect".
   */
  const warn = (line: string, text: string) => deps.receipt(theme.yellow(`  ${line}`), "warn", text)
  const danger = (line: string, text: string) => deps.receipt(theme.red(`  ${line}`), "bad", text)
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
  if (!shell.posix) warn(t.bannerShellFallback(shell.label), t.bannerShellFallback(shell.label))
  // MCP servers defined in the project but not yet approved must be announced at startup —
  // they don't start by default, and if something "configured but not in effect" gets not
  // a word on screen, the user just assumes the config is wrong and goes to edit a file
  // that's perfectly fine
  const waiting = deps.mcpStatuses().filter((one) => one.state === "needs-approval").length
  if (waiting > 0) warn(t.mcpBanner(waiting), t.mcpBanner(waiting))
  // ★ Same rule, harder version: a server definition that **can't be read** doesn't even
  //   rank as "not approved" — it never made the list at all. Say nothing on screen and
  //   the user sees "I clearly configured it, yet it's not there" — while `/mcp` would
  //   reply "no MCP servers configured", pushing them to edit a file that's fine.
  const broken = deps.mcpProblems().length
  if (broken > 0) warn(t.mcpBannerProblems(broken), t.mcpBannerProblems(broken))
  // ★ Third time for the same rule: this folder's AGENTS.md is **not in effect**, and
  //   that's the kind of thing a user spends half an hour suspecting they got the format
  //   wrong over. Stored things can be forgotten, what's written on screen can't
  const trustState = deps.trust.state()
  if (trustState !== "trusted") {
    const line = trustState === "checking" ? t.trustBannerChecking : trustState === "concerns" ? t.trustBannerConcerns : t.trustBanner
    if (trustState === "concerns") danger(line, line)
    else warn(line, line)
  }
  // ★ The same rule at its strongest: the classifier switch is saved, and with it off auto
  //   runs everything unscored. Shown in every mode, since Shift-Tab is one key from auto
  if (!deps.models.classifierEnabled()) danger(t.classifierOffBanner, t.classifierOffBanner)
  // Remembered allows must be announced at startup. They make some tool calls **stop
  // asking you**, which is exactly "invisible automation" — who approved it last time, and
  // what, is forgotten within a week
  // ★ Same rule, same reason: agentflow is **persisted** too. Someone who doesn't remember
  //   turning it on sees "why did it suddenly dispatch sixteen people", and those sixteen
  //   cost money
  const flow = deps.agentflow()
  if (flow !== false) {
    const line = t.agentflowBanner(flow, deps.flowTotal())
    warn(line, line)
  }
  const remembered = deps.gate.listApproved().length
  if (remembered > 0) {
    renderer.line(theme.dim(`  ${t.bannerRemembered(remembered)} · /permission`))
  }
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
 * Where a slash command goes after it runs.
 *
 *   true    — stop here, don't send it to the model
 *   false   — not a command at all; send it as-is as a message
 *   string  — the command **expanded into a prompt**; send that (`/init`)
 *   object  — what was typed is the message, and the model gets something along with it (a
 *             skill, see host/skill-command.ts)
 *
 * The third was added later. It exists because half of what `/init` does only the model
 * can do (reading through the repo), while the command itself has no runTurn — forcing a
 * turn to run here would mean writing the busy indicator and the queued next
 * message all over again in each host. Return a piece of text and all of that stays on
 * the host's usual path.
 */
type SlashOutcome = boolean | string | Pick<TurnInput, "text" | "context">

/**
 * Slash commands that can be **executed on the spot** even while a turn is running.
 *
 * ── Why this table exists ──
 * Running other slash commands mid-turn pulls the ground out from under it: `/clear`
 * swaps the session, `/compact` folds history, `/resume` switches to another session —
 * while the running turn rereads history from the store on every step. So they still
 * queue (see submitWhileBusy).
 *
 * ★ But these **only change a let**, and every one of those lets is read live: the system
 *   prompt is rebuilt every step, the permission mode is asked on every call, the
 *   interface language only affects the next frame (`/view` only replies). The only
 *   consequence of queueing them is "I flipped the switch, and it won't listen until
 *   it's done with this" — and `/agentflow` is exactly the one users want to press while
 *   **watching it grind away on its own**.
 *
 * ⚠ Before adding anything, ask: does this command touch session history, the model, or
 *   the running turn? An ordinary setting that touches any of them can't go in this table;
 *   /access and /ssh, which revoke access, are the exception — they explicitly interrupt
 *   work. That's how `/model` is kept out — the model is fixed at the start of the turn
 *   (see input.model in runner.start), and swapping it midway would have the rest of the
 *   turn's steps carry on with thinking blocks half of which belong to another provider.
 */
const LIVE_COMMANDS = ["/ssh", "/jobs", "/agents", "/access", "/detail",  "/agentflow", "/think", "/effort", "/permission", "/view", "/language"]

export function isLiveCommand(text: string): boolean {
  const name = text.trim().split(/\s+/)[0] ?? ""
  return LIVE_COMMANDS.includes(name.toLowerCase())
}

/**
 * Slash commands. For the return value see SlashOutcome.
 * Deliberately kept few — each one added is another chance for "the user thought it was
 * a message".
 *
 * ── Why async ──
 * Most commands are a synchronous one-line reply, but `/compact` dispatches an agent to
 * read the whole session, which takes tens of seconds. Have the caller await it, and
 * messages queued behind it **dutifully wait for it to finish** — fire-and-forget, and a
 * new message the user sends halfway through compaction gets folded in behind a summary
 * that doesn't contain it, then vanishes into thin air.
 */
async function slashCommand(
  raw: string,
  deps: InteractiveDeps,
  exit: () => void,
): Promise<SlashOutcome> {
  // ★ Match on the text with leading/trailing whitespace stripped. A command is a line on
  //   its own, and a trailing space shouldn't decide whether it's a command — completion
  //   leaves exactly one after filling in a command name (see bareHint in
  //   cli/commands.ts), and hand-typed `/help ` shows up everywhere. Without the trim none
  //   of them would match, and they'd be sent to the model as a message
  const text = raw.trim()
  if (await deps.extensions.command(text)) return true
  // The ones with arguments can't go through the exact-match switch below
  const arg = (name: string) => text.slice(name.length).trim()
  if (/^\/(jobs|agents)(\s|$)/.test(text)) {
    const [name, id, action] = text.split(/\s+/)
    try {
      if (name === "/agents" && id === "kill") {
        const killed = await deps.killAgents()
        deps.reply(killed.length > 0
          ? uiText(`Stopped ${killed.join(", ")}. They keep their conversations; the main agent can message them again.`, `已停止 ${killed.join("、")}。对话保留，主代理仍可发消息唤醒。`, `${killed.join("、")} を停止しました。会話は保持され、メインエージェントはメッセージで再開できます。`)
          : uiText("No subagents are working.", "没有正在工作的子代理。", "作業中のサブエージェントはありません。"))
      } else if (name === "/agents" && id && action === "suspend") {
        deps.reply(await deps.suspendAgent(id))
      } else if (id) deps.reply(await deps.jobOutput(id, action === "kill"))
      else deps.reply((name === "/agents" ? deps.agents() : deps.jobs()).map(j => `${j.id} · ${j.status}${j.setup?.model ? ` · ${j.setup.model}` : ""} · ${j.command}`).join("\n") || uiText(
        "No background tasks. Use /jobs <id> or /agents <id> for output; append kill to stop.",
        "暂无后台任务。使用 /jobs <id> 或 /agents <id> 查看输出；末尾加 kill 可停止。",
        "バックグラウンドタスクはありません。出力は /jobs <id> または /agents <id>、停止は末尾に kill を付けます。",
      ))
    } catch (error) { deps.reply(describe(error)) }
    return true
  }

  if (text === "/ssh" || text.startsWith("/ssh ")) {
    const value = arg("/ssh")
    const revoke = /^revoke (\S+)$/.exec(value)
    if (revoke) {
      deps.sshAccess.revoke(revoke[1] === "all" ? undefined : revoke[1])
      deps.interrupt()
      deps.stopAgents()
      deps.reply(uiText("SSH host authorization revoked; active calls are being cancelled.", "已撤销 SSH 主机授权，正在取消活动调用。", "SSH ホストの許可を取り消しました。実行中の呼び出しを中止しています。"))
    } else if (!value) deps.reply(uiText(
      `SSH hosts authorized for this conversation: ${deps.sshAccess.list().join(", ") || "(none)"}\n/ssh revoke HOST|all`,
      `本次会话已授权的 SSH 主机：${deps.sshAccess.list().join("、") || "（无）"}\n/ssh revoke HOST|all`,
      `このセッションで許可済みの SSH ホスト：${deps.sshAccess.list().join("、") || "（なし）"}\n/ssh revoke HOST|all`,
    ))
    else deps.reply(uiText("Usage: /ssh or /ssh revoke HOST|all", "用法：/ssh 或 /ssh revoke HOST|all", "使用方法：/ssh または /ssh revoke HOST|all"))
    return true
  }
  if (text === "/access" || text.startsWith("/access ")) {
    const match = /^\/access (add|revoke) (?:(read|write) (session|persistent) )?(.+)$/.exec(text)
    try {
      if (match?.[1] === "add" && match[2] && match[3]) {
        const grant = deps.access.add(resolve(deps.cwd, match[4]!), match[2] as "read" | "write", match[3] === "persistent")
        deps.reply(uiText(
          `Granted ${grant.mode} directory: ${grant.path} (${match[3]})`,
          `已授权${grant.mode === "read" ? "读取" : "写入"}目录：${grant.path}（${match[3] === "persistent" ? "长期" : "本次会话"}）`,
          `${grant.mode === "read" ? "読み取り" : "書き込み"}ディレクトリを許可しました：${grant.path}（${match[3] === "persistent" ? "永続" : "このセッション"}）`,
        ))
      } else if (match?.[1] === "revoke") {
        deps.interrupt()
        deps.stopAgents()
        await killAllJobs()
        deps.access.revoke(match[4] === "all" ? undefined : resolve(deps.cwd, match[4]!))
        deps.reply(uiText("Access revoked; running jobs stopped.", "已撤销路径授权，并停止正在运行的任务。", "パスの許可を取り消し、実行中のタスクを停止しました。"))
      } else {
        const grants = deps.access.list().map(g => uiText(
          `${g.mode} ${g.directory ? "directory" : "file"} ${g.path} (${g.persistent ? "persistent" : "session"})`,
          `${g.mode === "read" ? "读取" : "写入"} ${g.directory ? "目录" : "文件"} ${g.path}（${g.persistent ? "长期" : "本次会话"}）`,
          `${g.mode === "read" ? "読み取り" : "書き込み"} ${g.directory ? "ディレクトリ" : "ファイル"} ${g.path}（${g.persistent ? "永続" : "このセッション"}）`,
        )).join("\n")
        deps.reply(uiText(
          `Initial root: ${deps.access.root}\nOS sandbox: ${sandboxStatus(deps.access)}\n${grants}\n/access add read|write session|persistent /absolute/directory\n/access revoke /absolute/path|all`,
          `初始根目录：${deps.access.root}\n系统沙盒：${sandboxStatus(deps.access)}\n${grants}\n/access add read|write session|persistent /absolute/directory\n/access revoke /absolute/path|all`,
          `初期ルート：${deps.access.root}\nOS サンドボックス：${sandboxStatus(deps.access)}\n${grants}\n/access add read|write session|persistent /absolute/directory\n/access revoke /absolute/path|all`,
        ))
      }
    } catch (error) { deps.reply(describe(error)) }
    return true
  }
  if (text === "/detail" || text.startsWith("/detail ")) {
    const records = deps.store.listAll(deps.session.id).flatMap(m => m.parts).filter((p): p is ToolPart => p.type === "tool")
    const query = arg("/detail")
    const selected = query ? records.filter(p => p.callID === query || p.tool === query) : records.slice(-1)
    deps.reply(selected.map(p => toolDetails(p, deps.root)).join("\n") || uiText("No tool records yet.", "暂无工具记录。", "ツールの記録はまだありません。"))
    return true
  }

  if (text === "/permission" || text.startsWith("/permission ")) {
    await permissionCommand(arg("/permission"), deps)
    return true
  }
  if (text === "/sandbox" || text.startsWith("/sandbox ")) {
    const value = text.slice(8).trim()
    if (value && value !== "on" && value !== "off") { deps.reply(uiText("Usage: /sandbox on|off", "用法：/sandbox on|off", "使用方法：/sandbox on|off")); return true }
    if (value) await deps.setSandbox(value === "on")
    deps.reply(sandboxMessage({ preference: deps.access.sandboxEnabled, active: deps.access.sandboxActive, backend: sandboxBackend(), blocked: bwrapBlocked() }))
    return true
  }
  if (text === "/setting" || text === "/settings" || text === "/config") {
    await settingCommand(deps)
    return true
  }
  if (text === "/view" || text.startsWith("/view ")) {
    viewCommand(arg("/view"), deps)
    return true
  }
  if (text === "/think" || text.startsWith("/think ")) {
    thinkCommand(arg("/think"), deps)
    return true
  }
  if (text === "/effort" || text.startsWith("/effort ")) {
    effortCommand(arg("/effort"), deps)
    return true
  }
  if (text === "/agentflow" || text.startsWith("/agentflow ")) {
    agentflowCommand(arg("/agentflow"), deps)
    return true
  }
  if (text === "/mcp" || text.startsWith("/mcp ")) {
    await mcpCommand(arg("/mcp"), deps)
    return true
  }
  if (text === "/rewind" || text.startsWith("/rewind ")) {
    await rewindCommand(arg("/rewind"), deps, deps)
    return true
  }
  if (text === "/trust" || text.startsWith("/trust ")) {
    await trustCommand(arg("/trust"), deps)
    return true
  }
  if (text === "/language" || text.startsWith("/language ")) {
    languageCommand(arg("/language"), deps)
    return true
  }
  if (text === "/model" || text.startsWith("/model ")) {
    await modelCommand(arg("/model"), deps)
    return true
  }
  if (text === "/models" || text.startsWith("/models ")) {
    await modelCommand(arg("/models"), deps)
    return true
  }
  if (text === "/history-clean" || text.startsWith("/history-clean ")) {
    cleanHistoryCommand(arg("/history-clean"), deps)
    return true
  }
  // The old name. Not listed in completion (see aliases in cli/commands.ts), but if it can
  // be typed it must be recognized — answer a deleting command with "unknown command" and
  // the user's next step is guessing what it's called now
  if (text === "/clean-history" || text.startsWith("/clean-history ")) {
    cleanHistoryCommand(arg("/clean-history"), deps)
    return true
  }
  if (text === "/reset" || text.startsWith("/reset ")) {
    resetCommand(arg("/reset"), deps, exit)
    return true
  }
  if (text === "/compact" || text.startsWith("/compact ")) {
    await compactCommand(arg("/compact"), deps)
    return true
  }
  if (text === "/check" || text.startsWith("/check ")) {
    await checkCommand(arg("/check"), deps)
    return true
  }
  if (text === "/upgrade" || text.startsWith("/upgrade ")) {
    await upgradeCommand(arg("/upgrade"), deps)
    return true
  }
  // The only one that expands into a prompt: the folder is created here, AGENTS.md is
  // left to the model
  if (text === "/init" || text.startsWith("/init ")) return initCommand(arg("/init"), deps)
  switch (text) {
    case "/exit":
    case "/quit":
      exit()
      return true
    case "/resume":
      resumeCommand(deps)
      return true
    case "/help":
      deps.reply(theme.dim(t.helpPlain))
      return true
    case "/skills":
      skillsCommand(deps)
      return true
    case "/cache-hit":
      deps.reply(renderCacheMetrics(deps.diagnostics()))
      return true
    case "/debugger":
      if (deps.openDebugger) await deps.openDebugger()
      else deps.reply(renderCacheOverview(deps.diagnostics()))
      return true
    case "/context":
    case "/content":
      contextCommand(deps)
      return true
    case "/clear":
      clearCommand(deps)
      return true
    default:
      return (await skillTurn(deps.skillSet(), text)) ?? false
  }
}

/** What to send for an item once its text has been through slashCommand. undefined = nothing */
function expanded(item: TurnInput, outcome: SlashOutcome): TurnInput | undefined {
  if (outcome === true) return undefined
  return outcome === false ? item : { ...item, ...(typeof outcome === "string" ? { text: outcome } : outcome) }
}

/**
 * `/clear`: start a new session.
 *
 * Clearing only the screen left the model in the old conversation. Switch sessions instead. The old one **loses not a single word** — it still sits
 * in `/resume`, ready to be picked up any time. That's also the precondition for safely
 * changing this command's semantics: the cost is one extra `/resume`, not lost data.
 *
 * ── Why start a new one rather than empty the current one ──
 * Emptying means DELETEing a whole session's messages. And "I pressed clear to change the
 * subject" and "I pressed clear to destroy the last half hour" are two entirely different
 * things; nobody has ever asked for the latter.
 */
function clearCommand(deps: InteractiveDeps): void {
  const { stoppedAgents } = clearSession(deps)
  // ★ Reset the renderer first: it may be holding a half line of markdown the previous
  //   session never closed, and that would land in the new session's transcript
  deps.renderer.reset()
  deps.renderer.resetPlan()
  deps.settleContext()
  // Nothing else on screen changes — the old session's lines stay in the scrollback above
  // — so this line is the **only** evidence that the keypress did anything
  deps.reply(theme.dim(`  ${t.cleared}`))
  // Also say how many were stopped. Otherwise the ones the user sent out just never
  // report back, with no word why
  if (stoppedAgents > 0) deps.reply(theme.dim(`  ${t.agentsStopped(stoppedAgents)}`))
}

/**
 * `/think [on|off]`: toggle extended thinking, **remembered in config**.
 *
 * No argument means toggle — it's a two-state switch, and nobody uses a switch that makes
 * you remember "what's the argument called" every time. It's persisted because it isn't
 * a one-off choice: people who want to see how the model thinks want it every turn, and
 * `--thinking` would have to be retyped at every start.
 *
 * Effective next turn, no restart: it's read live every turn (see runTurn).
 */
function thinkCommand(arg: string, deps: InteractiveDeps): void {
  let next: boolean
  if (arg.length === 0) next = !deps.thinking()
  else if (arg === "on") next = true
  else if (arg === "off") next = false
  else {
    deps.reply(theme.red(`  ${t.unknownThink(arg)}`) + theme.dim(`\n  ${t.thinkingUsage}`))
    return
  }
  deps.setThinking(next)
  const line = theme.dim("  ") + theme.bold(next ? t.thinkingOn : t.thinkingOff)
  deps.reply(`${line}\n${theme.dim(`  ${next ? t.thinkingHint : t.thinkingRemembered}`)}`)
}

/**
 * `/effort [none|low|medium|high|xhigh|max|default]`: how hard the model thinks, **remembered
 * in config**.
 *
 * No argument shows the current level instead of cycling: with five levels, a bare
 * command that silently moves to the next one would leave the user counting presses.
 * `default` is spelled out rather than being "no argument" for the same reason — it's a
 * choice (stop sending the field), not a query.
 *
 * It is one level for the whole session and its subagents; each adapter rounds it to
 * what the current model takes (see providers/*.ts), so switching `/model` never turns
 * a remembered level into a 400.
 */
function effortCommand(arg: string, deps: InteractiveDeps): void {
  const show = (level: ReasoningEffort | undefined) => level ?? t.effortProviderDefault
  if (arg.length === 0) {
    deps.reply(theme.dim("  ") + theme.bold(t.effortNow(show(deps.effort()))) + theme.dim(`\n  ${t.effortUsage}`))
    return
  }
  if (arg !== "default" && !isReasoningEffort(arg)) {
    deps.reply(theme.red(`  ${t.unknownEffort(arg)}`) + theme.dim(`\n  ${t.effortUsage}`))
    return
  }
  const next = arg === "default" ? undefined : arg
  deps.setEffort(next)
  const line = theme.dim("  ") + theme.bold(t.effortNow(show(next)))
  deps.reply(`${line}\n${theme.dim(`  ${next ? t.effortHint : t.effortDefaultHint}`)}\n${theme.dim(`  ${t.effortRemembered}`)}`)
}

/**
 * `/agentflow [on|off|N]`: let it dispatch many subagents at once, arranged into a
 * pipeline. **Remembered in config**.
 *
 * Turning it on changes three things: the concurrency window (4 → N), the total cap
 * (8 → 24), and an extra section in system about how to split up work (see
 * prompt/agentflow.ts). `task`'s `after` parameter is **there either way** —
 * orchestration shouldn't hinge on a display switch; the switch only tunes the scale.
 *
 * ── Why confirm mode only gets a warning, not a block ──
 * A dozen-odd subagents will line up a dozen-odd approval boxes in front of the user,
 * which is genuinely unpleasant. But the permission mode is something they set
 * explicitly, and changing it for them takes away a security decision — far worse than
 * unpleasant. Say it clearly, then do as they said.
 */
function agentflowCommand(arg: string, deps: InteractiveDeps): void {
  const current = deps.agentflow()
  let next: number | false
  if (arg.length === 0) next = current === false ? FLOW_WINDOW : false
  else if (arg === "on") next = current === false ? FLOW_WINDOW : current
  else if (arg === "off") next = false
  else {
    const width = Number(arg)
    if (!isFlowWindow(width)) {
      deps.reply(
        theme.red(`  ${t.agentflowBadWidth(arg, FLOW_WINDOW_MIN, FLOW_WINDOW_MAX)}`) +
          theme.dim(`\n  ${t.agentflowUsage(FLOW_WINDOW_MIN, FLOW_WINDOW_MAX)}`),
      )
      return
    }
    next = width
  }

  deps.setAgentflow(next)
  const head = theme.dim("  ") + theme.bold(next === false ? t.agentflowOff : t.agentflowOn(next, deps.flowTotal()))
  const hint = theme.dim(`  ${next === false ? t.agentflowOffHint(MAX_AGENT_JOBS) : t.agentflowHint}`)
  // ★ The warning must come **when it's turned on**, not when the tenth box pops up
  const warn =
    next !== false && deps.gate.permissionMode === "confirm"
      ? `\n${theme.yellow(`  ⚠ ${t.agentflowConfirmWarning}`)}`
      : ""
  deps.reply(`${head}\n${hint}${warn}`)
}

/**
 * How old `/history-clean` clears when no day count is given. One week — see
 * cleanHistoryCommand
 */
const CLEAN_HISTORY_DAYS = 7

/**
 * Max lines in the directory list. Beyond that, just a count — the table is for spotting
 * "which project takes the space", not a ledger
 */
const CLEAN_DIR_LINES = 5

/**
 * `/history-clean [days] [confirm]`: delete old sessions sitting on this machine.
 *
 * ── Why this exists ──
 * Sessions **only ever accumulate**: one per start, another per `/clear`, and `/resume`
 * lists only the latest 50. After half a year, most of what sits in the store is stuff
 * nobody will ever open again, full text and all — code, paths, diffs. Undeletable
 * history is both an ever-growing chunk of disk and an unmanaged trail.
 *
 * ── Two steps, same reason as `/reset` ──
 * Without confirm it only **lists** what would be deleted: how many sessions, how many
 * messages, when the oldest one was, which directories they're spread across. This list
 * is the only chance to notice "wait, there's stuff in there I still want" before
 * pressing it. So `confirm` still **isn't a completion candidate** (see cli/commands.ts).
 *
 * ── The session in hand is never touched ──
 * Resume a three-week-old session and then tidy up while you're at it, and what gets
 * cleared is the very ground you're standing on. So the current session (along with the
 * subagents it dispatched) is kept unconditionally, guaranteed on the store side (see
 * staleHistory).
 */
function cleanHistoryCommand(arg: string, deps: InteractiveDeps): void {
  const words = arg.split(/\s+/).filter(Boolean)
  const confirmed = words.includes("confirm")
  const rest = words.filter((word) => word !== "confirm")
  const days = rest.length === 0 ? CLEAN_HISTORY_DAYS : Number(rest[0])
  if (rest.length > 1 || !Number.isFinite(days) || days < 0) {
    deps.reply(theme.red(`  ${t.cleanBadDays(rest.join(" "))}`) + theme.dim(`\n  ${t.cleanUsage}`))
    return
  }

  const now = Date.now()
  const sweep = deps.store.staleHistory(now - days * 86_400_000, [deps.session.id])
  if (sweep.ids.length === 0) {
    deps.reply(theme.dim(`  ${t.cleanNothing(days)}`))
    return
  }

  if (!confirmed) {
    const lines = [theme.bold(`  ${t.cleanTitle(days)}`)]
    lines.push(`    ${theme.bold(t.cleanCounts(sweep.sessions, sweep.messages))}`)
    if (sweep.agents > 0) lines.push(theme.dim(`    ${t.cleanAgents(sweep.agents)}`))
    if (sweep.oldest !== undefined && sweep.newest !== undefined) {
      lines.push(
        theme.dim(`    ${t.cleanRange(relativeTime(sweep.oldest, now), relativeTime(sweep.newest, now))}`),
      )
    }
    // Which directory takes the space. **Aligned by display width** — paths may contain
    // Chinese, and counting characters would skew the column
    const shown = sweep.directories.slice(0, CLEAN_DIR_LINES)
    const pad = Math.max(0, ...shown.map((entry) => displayWidth(entry.directory)))
    for (const entry of shown) {
      lines.push(theme.dim(`    ${padToWidth(entry.directory, pad)}  ${entry.sessions}`))
    }
    if (sweep.directories.length > shown.length) {
      lines.push(theme.dim(`    ${t.cleanMoreDirs(sweep.directories.length - shown.length)}`))
    }
    // The two weightiest lines each stand on their own, not mixed into the table above —
    // a table gets skimmed, these two need to be read
    lines.push(theme.yellow(`  ! ${t.cleanWarn}`))
    lines.push(theme.dim(`  ${t.cleanKeeps}`))
    lines.push("")
    lines.push(theme.bold(`  ${t.cleanConfirm(`/history-clean ${days === CLEAN_HISTORY_DAYS ? "" : `${days} `}confirm`)}`))
    deps.reply(lines.join("\n"))
    return
  }

  const was = fileBytes(deps.store.file)
  deps.store.deleteSessions(sweep.ids)
  deps.checkpoints.forget(sweep.ids)
  // After deleting we must VACUUM, or the file won't shrink by a single byte (see
  // store.vacuum). Failing to get the exclusive lock isn't a failure — the data is already
  // deleted; the file just couldn't be shrunk this time
  const blocked = deps.store.vacuum()
  const freed = was - fileBytes(deps.store.file)
  const done = [theme.dim(`  ${t.cleanDone(sweep.sessions + sweep.agents, sweep.messages)}`)]
  if (blocked !== undefined) done.push(theme.dim(`  ${t.cleanNotShrunk}`))
  else if (freed > 0) done.push(theme.dim(`  ${t.cleanFreed(`${compactNumber(freed)}B`)}`))
  deps.reply(done.join("\n"))
}

/**
 * How much disk the store takes.
 *
 * ★ **Count all three files together**: the store runs in WAL mode, and the few hundred KB
 *   just deleted are most likely still in `sessions.db-wal`; count only the main file and
 *   it reports "freed 0" — while `du` clearly shows half gone. Unreadable counts as 0: the
 *   number is only used to report "how much was freed", not worth aborting cleanup over.
 */
function fileBytes(path: string): number {
  let total = 0
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += statSync(path + suffix).size
    } catch {
      // Not having this file is perfectly normal (no WAL, or just checkpointed)
    }
  }
  return total
}

/**
 * `/reset [all] confirm`: delete everything belonging to alfa on this machine.
 *
 * ── Two steps, not one ──
 * Without confirm it only **lists** what would be deleted: which directories, how big,
 * what's in them. This list is the only chance to notice "wait, there's stuff in there I
 * don't want to lose" before pressing it — a y/N prompt can't give that chance, because
 * it doesn't spell out what's being deleted.
 *
 * ── confirm must be typed out in full ──
 * So it **isn't a completion candidate** (see cli/commands.ts): this command's only
 * safety boundary is "typing it out takes a few seconds", and a confirmation tab can fill
 * in is no confirmation at all.
 *
 * ── Exit after deleting ──
 * The process holds a resolved model and an open sessions.db. With the files gone but
 * those still around, the program enters a state that "looks normal but operates on
 * nonexistent things at every step". The actual deletion happens after cleanup (see
 * shutdown), otherwise SQLite would write the database file back when closing.
 */
function resetCommand(arg: string, deps: InteractiveDeps, exit: () => void): void {
  const words = arg.split(/\s+/).filter(Boolean)
  const all = words.includes("all")
  const confirmed = words.includes("confirm")

  const scope = resetScope(deps.root)
  const targets = all ? [...scope.global, ...scope.project] : scope.global
  if (targets.length === 0) {
    deps.reply(theme.dim(`  ${t.resetNothing}`))
    return
  }

  if (!confirmed) {
    const lines = [theme.bold(`  ${t.resetTitle}`)]
    for (const target of targets) {
      lines.push(`    ${theme.bold(target.path)}  ${theme.dim(`${compactNumber(target.bytes)}B`)}`)
      lines.push(theme.dim(`      ${target.what}`))
    }
    // The two weightiest lines each stand on their own, not mixed into the table above —
    // a table gets skimmed, these two need to be read
    if (targets.some((target) => target.hasCredentials)) lines.push(theme.yellow(`  ! ${t.resetHasKeys}`))
    lines.push(theme.yellow(`  ! ${t.resetSessions}`))
    // The project directory is **not deleted by default**, but we must say it's there —
    // otherwise after a "complete reset" the model still remembers last round's notes, and
    // the user has no idea where they came from
    if (!all && scope.project.length > 0) {
      lines.push(theme.dim(`  ${t.resetProjectNote(scope.project[0]!.path)}`))
    }
    lines.push("")
    lines.push(theme.bold(`  ${t.resetConfirm(`/reset ${all ? "all " : ""}confirm`)}`))
    deps.reply(lines.join("\n"))
    return
  }

  deps.reset(targets)
  deps.reply(theme.dim(`  ${t.resetExiting}`))
  exit()
}

/**
 * `/setting`: lay out all settings on one screen.
 *
 * ── Why this command does almost nothing itself ──
 * That screen needs arrow keys and a cell that accepts characters, and pipes have none of
 * that. So this only **decides whether that screen exists**: if so, open it;
 * if not, fall back to the way out it always had — slash commands one by one. The
 * fallback lists the command names because this person has just proven they can't
 * remember them (otherwise they wouldn't have typed this one).
 */
async function settingCommand(deps: InteractiveDeps): Promise<void> {
  if (deps.openSettings) {
    await deps.openSettings()
    return
  }
  deps.reply(theme.dim(`  ${t.settingNoScreen}`))
}

/**
 * `/model [provider/model]`: see which one is in use, or switch on the spot.
 *
 * ── Why switching models doesn't clear history ──
 * What changes is "who answers next", not "start over". The whole conversation is carried
 * over as-is — the most common moment for this command is precisely "the cheap one is
 * stuck, switch to a strong one and keep going", and at that point history is the entire
 * value. Anyone who really wants to start over has `/clear`.
 *
 * The only thing that can't be carried over is **thinking blocks**: they're signed and
 * only the original vendor accepts them, so switching provider means dropping them
 * (agent/to-model-messages.ts has long been doing this, comparing providerID+modelID one
 * by one). So the receipt must say so — otherwise all the user notices is "after the
 * switch it seems to have forgotten what it was just thinking".
 *
 * ── Why list the candidates when there's no argument ──
 * Same reason as `/permission`: a command whose arguments you can only guess might as
 * well not exist. And it's worse here — the argument is a model name nobody can remember.
 */
async function modelCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const snapshot = deps.meter.snapshot
  const window = t.modelWindow(compactNumber(snapshot.limit), compactNumber(snapshot.budget))

  if (arg.length === 0) {
    const current = deps.spec()
    // ★ If that screen exists, open it straight on the **model page**. Bare `/model` has
    //   always been this command's most common use, and today its answer is "here's a
    //   list, now please type one of its lines back by hand" — nobody can remember those
    //   model names, and completion means retyping the command too. Picking one with the
    //   arrow keys and pressing enter is how this should have worked all along
    if (deps.openSettings) {
      await deps.openSettings("model")
      return
    }
    const lines = [theme.dim("  ") + t.modelCurrent(theme.bold(current)) + theme.dim(` · ${window}`)]
    const choices = deps.models.choices()
    if (choices.length === 0) lines.push(theme.dim(`  ${t.modelNoChoices}`))
    else {
      lines.push(theme.dim(`  ${t.modelChoicesTitle}`))
      for (const spec of choices) {
        // The current one stays in the list too, just marked — with "where you are"
        // removed from the list, the reader has to go through it first to know whether
        // they're on it
        lines.push(spec === current ? theme.green("  ● ") + theme.bold(spec) : `    ${theme.dim(spec)}`)
      }
    }
    lines.push(theme.dim(`  ${t.modelUsage}`))
    deps.reply(lines.join("\n"))
    return
  }

  if (arg === deps.spec()) {
    deps.reply(theme.dim(`  ${t.modelAlready(arg)}`))
    return
  }

  const failure = deps.models.switch(arg)
  if (failure) {
    deps.reply(theme.red(`  ${failure}`) + theme.dim(`\n  ${t.modelUsage}`))
    return
  }

  // ★ Read the window live: the one above is from **before the switch**. Going from 200k
  //   to 30k, a receipt showing the old window is telling a lie on the spot, and this line
  //   is exactly what the user uses to judge "how much longer can we go"
  const after = deps.meter.snapshot
  const lines = [
    theme.dim("  ") +
      theme.bold(t.modelSwitched(arg)) +
      theme.dim(` · ${t.modelWindow(compactNumber(after.limit), compactNumber(after.budget))}`),
    theme.dim(`  ${t.modelKeepsHistory}`),
  ]
  // Switching to a model that doesn't support it while /think is on: from then on that
  // switch silently does nothing
  if (deps.thinking() && !deps.models.supportsThinking()) {
    lines.push(theme.yellow(`  ${t.modelNoThinking(arg)}`))
  }
  const blocked = deps.models.rememberBlockedBy()
  lines.push(blocked ? theme.yellow(`  ${t.modelEnvWins(blocked)}`) : theme.dim(`  ${t.modelRemembered}`))
  deps.reply(lines.join("\n"))
  // ★ Going from 200k to 30k, a session that had plenty of room a moment ago may no longer
  //   fit on the spot. This must be said **before** the next turn — find out it's over the
  //   limit only after sending, and all the user has left is an error
  deps.settleContext()
}

/**
 * `/permission [mode|forget]`.
 *
 * With no argument, report the current state and list the options — a command whose
 * arguments you can only guess might as well not exist. The current state **includes the
 * remembered allows**: together with the mode they decide "will this call ask you", and
 * a rule that's stored but can't be looked up is the same thing as an invisible
 * automatic allow.
 */
async function permissionCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  if (arg === "forget") {
    forgetCommand(deps)
    return
  }
  if (arg.length === 0) {
    const current = deps.gate.permissionMode
    const lines = [theme.dim("  ") + t.currentMode(theme.bold(current), modeInfo(current).hint)]
    for (const mode of MODES) {
      const marker = mode === current ? theme.green("  ● ") : "    "
      lines.push(marker + theme.bold(mode.padEnd(12)) + theme.dim(modeInfo(mode).hint))
    }
    lines.push(...rememberedLines(deps))
    lines.push(theme.dim(`  ${t.modeHowTo}`))
    deps.reply(lines.join("\n"))
    return
  }
  const mode = normalizeMode(arg)
  if (!mode) {
    deps.reply(theme.red(`  ${t.unknownMode(arg, [...MODES, "forget"].join(", "))}`))
    return
  }
  await deps.setMode(mode)
  deps.reply(theme.dim("  ") + t.currentMode(theme.bold(mode), modeInfo(mode).hint))
}

/** List at most this many remembered allows. Beyond that, go look at the json */
const REMEMBERED_SHOWN = 8

function rememberedLines(deps: InteractiveDeps): string[] {
  const rules = deps.gate.listApproved()
  if (rules.length === 0) return []
  const out = ["", theme.dim("  ") + t.rememberedTitle(rules.length)]
  for (const rule of rules.slice(0, REMEMBERED_SHOWN)) {
    out.push(theme.cyan("  · ") + theme.dim(rule.permission.padEnd(6)) + rule.pattern)
  }
  if (rules.length > REMEMBERED_SHOWN) out.push(theme.dim(`    ${t.rememberedMore(rules.length - REMEMBERED_SHOWN)}`))
  out.push(theme.dim(`  ${t.rememberedHowTo}`))
  return out
}

/**
 * `/permission forget`: clear all allows remembered for this workspace.
 *
 * Memory and disk are cleared together. Clear only one side and: memory only → they come
 * back at the next start; disk only → they stay in effect for this session while the user
 * thinks they've been revoked.
 */
function forgetCommand(deps: InteractiveDeps): void {
  const count = deps.gate.forgetApproved()
  forgetApprovals(deps.root)
  deps.reply(theme.dim("  ") + (count === 0 ? t.forgotNothing : t.forgotApprovals(count)))
}

/**
 * `/resume`: switch to another session and carry on.
 *
 * Only responsible for "is there anything to pick" and "bring up the UI". Which session
 * to pick is asked by the host, and switching over is done by restore() — keeping these
 * three apart is what lets `--resume` (at startup) and `/resume` (once running) take the
 * same path.
 */
function resumeCommand(deps: InteractiveDeps): void {
  if (sessionChoices(deps).length === 0) {
    deps.reply(theme.dim(`  ${t.resumeEmpty}`))
    return
  }
  deps.openResume()
}

/**
 * Sessions in this directory that can be resumed. Capped at 50: beyond that they can't be
 * told apart by date anyway.
 */
function sessionChoices(deps: InteractiveDeps): SessionInfo[] {
  return deps.store.listSessions({ directory: deps.cwd, limit: 50 })
}

/** A pipe cannot ask which row to choose; prefer the newest session that is not current. */
export function pipedResumeTarget(sessions: readonly SessionInfo[], currentID: string): SessionInfo | undefined {
  return sessions.find((session) => session.id !== currentID)
}

/**
 * Resume an old session.
 *
 * Two things done together; leave out either and it breaks:
 *   ① Swap the current session — otherwise new messages are written into another
 *      session, with no error
 *   ② Replay history into the scrollback — otherwise "it remembers, you can't see", and
 *      people start repeating what they already said
 *
 * `clear` runs right after the renderer reset. No caller passes one at present: the
 * previous session's lines simply stay in the terminal's scrollback above the replay.
 */
function restore(
  deps: InteractiveDeps,
  info: SessionInfo,
  options: { replay?: boolean; clear?: () => void } = {},
): void {
  let switched: SwitchResult
  try {
    switched = resumeSession(deps, info.id)
  } catch (error) {
    if (!(error instanceof SessionInUseError)) throw error
    deps.receipt(theme.yellow(`  ⌁ ${error.message}`), "warn", error.message)
    return
  }
  const { history, stoppedAgents } = switched
  // ★ Reset first, then clear. The renderer may be holding a half line of markdown the
  //   previous session never closed — the other order would have that half line **land
  //   in the new session's transcript** after clearing
  deps.renderer.reset()
  options.clear?.()

  let restored = info.messages
  deps.renderer.resetPlan()
  if (options.replay !== false) {
    restored = replay(history, {
      line: (text) => deps.renderer.line(text),
      handle: (event) => deps.renderer.handle(event),
    })
    // After replay, finalize the half line markdown is holding, so it doesn't stick to
    // the first thing the user says next
    deps.renderer.reset()
  }
  deps.receipt(theme.dim(`  ⏎ ${t.resumed(restored)}`), "good", t.resumed(restored))
  if (stoppedAgents > 0) deps.receipt(theme.dim(`  · ${t.agentsStopped(stoppedAgents)}`), "info", t.agentsStopped(stoppedAgents))
  // After "resumed": for a nearly full session the reminder then won't jump ahead of
  // "restored N messages" and read as if it were about another session
  deps.settleContext()
}



/**
 * `/context` (alias `/content`): what's in the window right now.
 *
 * ── Why this command exists ──
 * The cell on the status line only answers "how much is left", while the decision people
 * really need to make when the window is nearly full is "which chunk to cut". That
 * decision depends on the composition: if 80% is tool results, the answer is compaction;
 * if 80% is the system prompt, the answer is stop piling things into AGENTS.md. A gauge
 * that only reports the total keeps people guessing wrong.
 */
function contextCommand(deps: InteractiveDeps): void {
  deps.reply(renderContextReport(deps.measure(), deps.spec()))
}

/**
 * `/check [on|off]`: the automatic check before wrapping up.
 *
 * No argument = **run it once right now**, not print "it's on". Nine times out of ten
 * this command is typed when "I want to know whether it's red right now", and only
 * actually running it can answer that.
 *
 * This manual run's result isn't fed back to the model: the user wanted to take a look
 * themselves, not direct it to go fix things — if they want it fixed, one sentence does
 * it, and that sentence is the real instruction.
 */
async function checkCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  if (arg === "on" || arg === "off") {
    const on = arg === "on"
    deps.check.setEnabled(on)
    const command = deps.check.command()
    if (on && !command) {
      deps.reply(theme.dim(`  ${t.checkNone}`))
      return
    }
    deps.reply(theme.dim(`  ${on ? t.checkOnNow(command ?? "") : t.checkOffNow}`))
    return
  }
  if (arg.length > 0) {
    deps.reply(theme.dim(`  ${t.unknownThink(arg)}`))
    return
  }

  const command = deps.check.command()
  if (!command) {
    deps.reply(theme.dim(`  ${t.checkNone}`))
    return
  }
  if (!deps.check.enabled()) {
    deps.reply(theme.dim(`  ${t.checkOffNow}`))
    return
  }

  // Running it may take several seconds. The busy indicator must light up, or the UI
  // looks dead
  deps.setBusy(true)
  deps.reply(theme.dim(`  ${t.checkRunning(command)}`))
  try {
    await deps.check.run()
  } finally {
    deps.setBusy(false)
  }
}

/**
 * `/upgrade [check|force]`: replace this binary without leaving the session.
 *
 * ── Why it deserves an entry point inside the session too ──
 * "A new version is out" shows up on the startup banner (see noticeUpdate), and at that
 * moment this window is all the user has in hand. Ask them to open another terminal to
 * upgrade, abandoning the session they're halfway through, and most people drop it on
 * the spot — so the reminder repeats every day and the version doesn't move for a month.
 *
 * ── Two levels ──
 *   /upgrade         install if there's a new version; if already latest, just say so
 *                    (`/upgrade check` is accepted as the same thing — see inside)
 *   /upgrade force   re-download and reinstall even if already latest (the only self-rescue
 *                    when the install is broken)
 *
 * `--force` / `-f` are accepted too: that's how the command line spells it, and "the same
 * thing needs two spellings in two places" is pure memory burden.
 *
 * ── No restart after switching ──
 * What gets replaced is the file on disk; the running process is still the old one (on
 * POSIX it holds the inode). So this command **doesn't end the session** — getting kicked
 * out mid-conversation is far worse than using the new version a few minutes later. The
 * cost is that the receipt must spell out "takes effect after restart", or the user will
 * assume the new features are there right away.
 */
async function upgradeCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const word = arg.trim().replace(/^--?/, "").toLowerCase()
  const force = word === "force" || word === "f"
  // `check` is still accepted, but it **is** /upgrade.
  //
  // It was once "check without installing": wanting to know whether there's a new
  // version isn't wanting to switch now. But that path split something that was really a
  // single action into two entry points — the user types check out of habit, gets
  // "already latest", and then has to type it again without an argument to actually
  // upgrade. And "check" is the first step of upgrading anyway: run it with no argument,
  // and if it's already latest it likewise just tells you so and installs nothing
  if (word.length > 0 && !force && word !== "check") {
    deps.reply(theme.red(`  ${t.upgradeUnknown(arg.trim())}`) + theme.dim(`\n  ${t.upgradeUsage}`))
    return
  }

  // ── Actually downloading and installing ──
  const controller = new AbortController()
  const progress = quarters()
  deps.reply(theme.dim(`  ${t.upgradeChecking}`))

  deps.setBusy(true)
  let outcome
  try {
    outcome = await upgrade({
      force,
      signal: controller.signal,
      onProgress: (event) => {
        const line = upgradeLine(event) ?? progress(event)
        if (line) deps.reply(theme.dim(`  ${line}`))
      },
    })
  } finally {
    deps.setBusy(false)
  }

  // "alfa on this machine was replaced once" must leave a
  // trace in the conversation — same rule as permission receipts (the approval box closes
  // and leaves one line; see confirm in cli/confirm.ts)
  switch (outcome.status) {
    case "current":
      deps.reply(theme.dim(`  ${t.upgradeCurrent(outcome.version)}`))
      return
    case "updated": {
      const line = t.upgradeDone(outcome.from, outcome.to)
      deps.receipt(theme.green(`  ✓ ${line}`), "good", line)
      deps.reply(theme.dim(`    ${outcome.path}`))
      return
    }
    case "cancelled":
      deps.reply(theme.yellow(`  ${t.upgradeCancelled}`))
      return
    case "blocked": {
      // "Couldn't even ask" and "something broke" are two different messages: the former
      // isn't a failure, it's "this can't be answered right now". Report it as a failure
      // and the user goes hunting for an error that doesn't exist (see reason in
      // update/upgrade.ts)
      const line = outcome.reason === "unreachable" ? t.upgradeUnreachable : t.upgradeFailed(outcome.why)
      deps.receipt(theme.red(`  ✗ ${line}`), "bad", line)
      return
    }
  }
}

/**
 * `/init`: so that from the next session on, this project doesn't have to be learned
 * from scratch again.
 *
 * See the long comment in prompt/init.ts. This only handles three things: create the
 * folder on the spot, say what was created, then expand the other half into a prompt and
 * hand it back to the host (see SlashOutcome).
 *
 * ── Carry on even if the folder can't be created ──
 * The folder only gets a README here; AGENTS.md is what this command is really after.
 * Blocking the whole thing over a read-only mount would let a minor failure wreck the
 * main success.
 *
 * ── `/init 重点看后端` ("focus on the backend") ──
 * Whatever follows is carried into the prompt as-is. It's what users instinctively try
 * the first time they use this command, and "unknown command" is the least reasonable
 * answer in that position.
 */
function initCommand(note: string, host: InitHost): string {
  const scaffold = initScaffold(host.root)
  if (scaffold.created.length > 0) {
    const line = t.initCreated(scaffold.created.join(", "))
    host.receipt(theme.dim(`  + ${line}`), "good", line)
  }
  if (scaffold.failed) {
    const line = t.initScaffoldFailed(scaffold.failed)
    host.receipt(theme.yellow(`  ⌁ ${line}`), "warn", line)
  }
  host.reply(theme.dim(`  ${t.initWriting}`))
  return initPrompt({
    root: host.root,
    existing: existsSync(join(host.root, AGENTS_FILE)),
    ...(note.length > 0 ? { note } : {}),
  })
}

/**
 * The three things `/init` needs. A narrow interface rather than taking InteractiveDeps,
 * so that `--prompt "/init"` works too — on that path InteractiveDeps hasn't been
 * assembled yet.
 */
interface InitHost {
  root: string
  receipt(line: string, tone: NoteTone, text: string): void
  reply(text: string): void
}

/**
 * Recognize a slash command in a `--prompt` run.
 *
 * Only `/init`, and this isn't "support one now, add more later" — in one-shot mode,
 * `/think`, `/permission` and the like all change things for the **next session**, which
 * in a process that exits right after running amounts to doing nothing. `/init` is
 * different: it changes the disk, which persists after exit.
 */
function expandOneShot(text: string, host: InitHost): string {
  if (text === "/init" || text.startsWith("/init ")) return initCommand(text.slice("/init".length).trim(), host)
  return text
}

/**
 * `/compact [auto on|off] [what to keep]`: fold history into handoff notes.
 *
 * ── It folds **the copy sent to the model**, not the one in the store ──
 * See CompactPart in session/schema.ts: not a word of the original is deleted; it's all
 * still in the store, and `/resume` replays it. So this command is safe — the worst case
 * is a poorly written summary, and even then the original is still there and `/resume`
 * can pick it back up.
 *
 * ── The argument is free text, not a subcommand ──
 * Apart from the `auto` branch, everything that follows is handed as-is to the compaction
 * agent as "what to take special care to keep this time" (see CompactRequest.focus).
 * Compaction is lossy, and only the user knows which part can't afford the loss — looking
 * at a whole session, the model can't tell that "those three lines of error are the
 * whole point of the last two days".
 */
async function compactCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const words = arg.split(/\s+/).filter(Boolean)
  if (words[0]?.toLowerCase() === "auto") {
    autoCompactCommand(words.slice(1).join(" ").toLowerCase(), deps)
    return
  }
  const outcome = await compactSession(deps, { ...(arg.length > 0 ? { focus: arg } : {}) })
  if (outcome.status === "nothing") deps.reply(theme.dim(`  ${t.compactNothing}`))
}

/**
 * `/skills` — which playbooks are at hand, and which ones failed to load.
 *
 * "The broken ones" must be spelled out: when a skill is missing its description or has
 * a space in its name, the symptom is that it **doesn't show up at all**, and all the
 * user has is "but I definitely wrote one". The error must say which file and what's
 * wrong.
 */
function skillsCommand(deps: InteractiveDeps): void {
  const set = deps.skillSet()
  const lines: string[] = []

  if (set.skills.length === 0) {
    lines.push(theme.dim(`  ${t.skillsEmpty}`))
  } else {
    lines.push(theme.dim(`  ${t.skillsCount(set.skills.length)}`))
    for (const one of set.skills) {
      lines.push(`  ${theme.bold(one.name)} ${theme.dim(one.origin)}`)
      lines.push(`      ${theme.dim(one.description)}`)
    }
  }

  if (set.library.length > 0) {
    lines.push("", theme.dim(`  ${t.skillsShelf(set.library.length)}`))
    for (const one of set.library) {
      lines.push(`  ${theme.dim(one.name)} ${theme.dim(one.description)}`)
    }
  }

  if (set.problems.length > 0) {
    lines.push("", theme.yellow(`  ${t.skillsProblems(set.problems.length)}`))
    for (const one of set.problems) lines.push(`      ${theme.dim(one.source)} — ${theme.yellow(one.why)}`)
  }
  deps.reply(lines.join("\n"))
}

/**
 * `/mcp` — see which servers this session has connected, and approve the ones coming from
 * the project.
 *
 * ── Why approval is a command, not a box that pops up at startup ──
 * A startup popup gets dismissed with eyes closed: at that moment the user is thinking "I
 * want to get to work", not "I want to audit a process list someone else wrote". Yet the
 * risk here can only be judged by looking carefully — a project's `.alfa/mcp.json` can
 * specify **commands to run**, so cloning an unfamiliar repo adds one more execution
 * path. So the default is **not to start them**; the banner says how many are waiting,
 * and `/mcp` lays them out, command lines included, for the user to see.
 */
async function mcpCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const words = arg.split(/\s+/).filter((one) => one.length > 0)

  if (words[0] === "reconnect" && words.length > 1) {
    const name = words.slice(1).join(" ")
    if (await deps.mcpReconnect(name)) deps.reply(theme.green(`  ${t.mcpReconnected(name)}`))
    else deps.reply(theme.red(`  ${deps.mcpStatuses().some((one) => one.name === name && one.state === "failed") ? t.mcpNotReconnected(name) : t.mcpNotThere(name)}`))
    return
  }
  if (words[0] === "trust" || words[0] === "allow") {
    const name = words.slice(1).join(" ")
    if (name.length === 0) {
      deps.reply(theme.dim(`  ${t.mcpUsage}`))
      return
    }
    if (!deps.mcpApprove(name)) {
      deps.reply(theme.red(`  ${t.mcpUnknown(name)}`))
      return
    }
    deps.reply(theme.green(`  ${t.mcpApproved(name)}`))
    return
  }

  if (words.length > 0) {
    deps.reply(theme.dim(`  ${t.mcpUsage}`))
    return
  }

  // Asked now, not remembered: "ready" has to be true at the moment somebody reads it
  const statuses = await deps.mcpCheck()
  const shelf = deps.mcpShelf()
  const problems = deps.mcpProblems()
  /**
   * ★ The malformed entries. **They need saying even more than "none configured" does.**
   *
   * These unreadable definitions originally never showed a single word: loadMcpConfig
   * deliberately doesn't throw (a bad config shouldn't stop the program from starting),
   * and then the caller took problems and threw them away. So someone missing a comma in
   * `.alfa/mcp.json` got this from `/mcp`: "no MCP servers configured — add them under
   * "mcp" in config.json" — a line pointing them somewhere else. They edited the file that
   * was fine, while the one actually broken was never even mentioned.
   */
  const problemLines = problems.map(
    (one) => `  ${theme.yellow("●")} ${theme.bold(one.name ?? "?")} ${theme.dim(one.source)}\n      ${theme.yellow(one.why)}`,
  )

  if (statuses.length === 0) {
    const empty = problems.length > 0 ? [...problemLines] : [theme.dim(`  ${t.mcpEmpty}`)]
    // Not a single server connected, but something on the shelf: exactly the occasion
    // most worth a word — the user has most likely switched projects and forgot this one
    // needs a `use`
    if (shelf.length > 0) empty.push(theme.dim(`  ${t.mcpShelf(shelf.length, shelf.join(", "))}`))
    deps.reply(empty.join("\n"))
    return
  }

  const lines = statuses.map((one) => {
    const mark =
      one.state === "ready"
        ? theme.green("●")
        : one.state === "failed"
          ? theme.red("●")
          : one.state === "needs-approval"
            ? theme.yellow("●")
            : theme.dim("○")
    const head = `  ${mark} ${theme.bold(one.name)} ${theme.dim(one.origin)}`
    const unknown = one.unknownTools ? `\n      ${theme.yellow(t.mcpUnknownTools(terminalText(one.unknownTools.join(", "))))}` : ""
    if (one.state === "ready") return `${head}  ${theme.dim(t.mcpTools(one.tools))}${unknown}`
    if (one.state === "failed") return `${head}\n      ${theme.red(terminalText(one.why ?? "failed"))}${one.tools > 0 ? `\n      ${theme.dim(t.mcpAgain)}` : ""}`
    if (one.state === "needs-approval") return `${head}\n      ${theme.yellow(t.mcpPending(one.source))}${one.shown ? `\n      ${theme.dim(terminalText(one.shown))}` : ""}`
    if (one.state === "connecting") return `${head}  ${theme.dim(t.mcpConnecting)}`
    return `${head}  ${theme.dim(t.mcpOff)}`
  })
  if (problemLines.length > 0) lines.push(...problemLines)
  if (shelf.length > 0) lines.push("", theme.dim(`  ${t.mcpShelf(shelf.length, shelf.join(", "))}`))
  const pending = statuses.filter((one) => one.state === "needs-approval").length
  if (pending > 0) lines.push("", theme.dim(`  ${t.mcpUsage}`))
  deps.reply(lines.join("\n"))
}

/**
 * `/trust [on | off | check]`.
 *
 * ── Why this command must exist ──
 * The "take a look first" path is **one-off**: once the check has run, it's settled. But
 * people's judgment of a repo changes — yesterday it was cloned just to look around,
 * today they're starting to commit to it. Without this command, the only way to change
 * one's mind is to hand-edit a key in config.json they most likely don't know exists.
 *
 * ★ `off` takes effect on the spot: the very next step's system prompt no longer carries
 *   those files (see the trustProject star in buildSystemParts). Not "next start" — a
 *   safety switch that needs a restart to take effect isn't protecting you yet at the
 *   moment you press it.
 */
async function trustCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const summary = trustSummary(deps.root, deps.trust.state(), deps.trust.at())

  if (arg.length === 0) {
    const lines = [theme.dim("  ") + summary]
    // When untrusted, also spell out "what this means". A bare state word doesn't let
    // the user judge whether they should change it
    if (deps.trust.state() === "concerns") {
      lines.push(theme.red(`  ${t.trustConcernAction}`))
      const detail = deps.trust.concern()
      if (detail) lines.push(theme.red(detail))
    } else if (deps.trust.state() !== "trusted") lines.push(theme.dim(`  ${t.trustNowUntrusted}`))
    lines.push(theme.dim(`  ${t.trustUsage}`))
    deps.reply(lines.join("\n"))
    return
  }

  if (arg === "on") {
    deps.trust.set("trusted")
    deps.receipt(theme.green(`  ✓ ${t.trustNowTrusted}`), "good", t.trustNowTrusted)
    return
  }
  if (arg === "off") {
    deps.trust.set("untrusted")
    deps.receipt(theme.yellow(`  ! ${t.trustNowUntrusted}`), "warn", t.trustNowUntrusted)
    return
  }
  if (arg === "check") {
    const why = await deps.trust.check()
    if (why) deps.reply(theme.yellow(`  ${why}`))
    else deps.reply(theme.dim(`  ${t.trustChecking}`))
    return
  }

  deps.reply(theme.red(`  ${t.unknownThink(arg)}`) + theme.dim(`\n  ${t.trustUsage}`))
}

/** `/compact auto [on|off]`: the auto-compaction switch, remembered in config */
function autoCompactCommand(arg: string, deps: InteractiveDeps): void {
  let next: boolean
  if (arg.length === 0) next = !deps.autoCompact()
  else if (arg === "on") next = true
  else if (arg === "off") next = false
  else {
    deps.reply(theme.red(`  ${t.unknownThink(arg)}`) + theme.dim(`\n  ${t.autoCompactUsage}`))
    return
  }
  deps.setAutoCompact(next)
  const { budget, compactAt } = deps.meter.snapshot
  const line = theme.dim("  ") + theme.bold(next ? t.autoCompactOn : t.autoCompactOff)
  deps.reply(`${line}\n${theme.dim(`  ${next ? t.autoCompactOnHint(budget > 0 ? Math.round((compactAt / budget) * 100) : 100) : t.autoCompactOffHint}`)}`)
}

/**
 * `/view`: the single-column transcript is the only view, so this just says so and
 * points at the scrollback and `/detail`. Kept rather than deleted for anyone who still
 * types `/view stream` — "unknown command" would leave them guessing where the other view
 * went.
 */
function viewCommand(_arg: string, deps: InteractiveDeps): void {
  deps.reply(uiText(
    "The single-column transcript is the only view. Use terminal scrollback or /detail.",
    "目前仅提供单栏会话视图。可使用终端回滚记录或 /detail 查看详情。",
    "現在は 1 列の会話表示のみです。端末のスクロールバックまたは /detail を利用してください。",
  ))
}

/**
 * `/language [interface|reply] [auto|en|zh|ja]`.
 *
 * Two separate settings because they really are different: the interface language is
 * this program's own copy, the reply language is what the model speaks. A native Chinese
 * speaker working in Japan wants an English UI with Chinese replies — tie them together
 * and half the people always have to make do.
 */
function languageCommand(arg: string, deps: InteractiveDeps): void {
  const parts = arg.split(/\s+/).filter((part) => part.length > 0)
  const kind = parts[0]
  const value = parts[1]

  if (kind === undefined) {
    deps.reply(
      theme.dim("  ") +
        t.currentLanguage(languageLabel(deps.language.interface), languageLabel(deps.language.reply)) +
        "\n" +
        theme.dim(`  ${t.languageUsage}`),
    )
    return
  }
  if (kind !== "interface" && kind !== "reply") {
    deps.reply(theme.red(`  ${t.unknownLanguageKind(kind)}`) + "\n" + theme.dim(`  ${t.languageUsage}`))
    return
  }
  const label = kind === "interface" ? t.languageInterface : t.languageReply
  if (value === undefined) {
    deps.reply(
      theme.dim("  ") +
        t.languageSwitched(label, languageLabel(deps.language[kind])) +
        "\n" +
        theme.dim(`  ${t.languageUsage}`),
    )
    return
  }
  if (!isLanguageChoice(value)) {
    deps.reply(theme.red(`  ${t.unknownLanguage(value, LANGUAGE_CHOICES.join(", "))}`))
    return
  }

  deps.language[kind] = value
  // The interface language switches immediately; the reply language takes effect next
  // turn — it's spliced into the system prompt, and the running turn was sent long ago
  if (kind === "interface") setInterfaceLanguage(value)
  rememberLanguage(kind, value)
  // ★ The label must be **fetched again** after switching languages: if it still says
  //   "interface language" in the old language after switching to Japanese, the very first
  //   line of feedback is in the old language and looks like the switch didn't work
  const settled = kind === "interface" ? t.languageInterface : t.languageReply
  deps.reply(theme.dim("  ") + t.languageSwitched(settled, languageLabel(value)))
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
          switch: spec => {
            const failure = deps.models.switch(spec)
            if (!failure) deps.settleContext()
            return failure
          },
          rememberBlockedBy: () => deps.models.rememberBlockedBy(),
          setClassifier: spec => deps.models.setClassifier(spec),
          setClassifierEnabled: on => deps.models.setClassifierEnabled(on),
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
  for await (const line of readLines(process.stdin)) {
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

async function* readLines(input: NodeJS.ReadStream): AsyncGenerator<string> {
  input.setEncoding("utf8")
  let buffer = ""
  for await (const chunk of input as AsyncIterable<string>) {
    buffer += chunk
    let at = buffer.indexOf("\n")
    while (at !== -1) {
      yield buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      at = buffer.indexOf("\n")
    }
  }
  if (buffer.length > 0) yield buffer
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
