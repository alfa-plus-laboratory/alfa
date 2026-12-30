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
 * file decides what to start and with which model, and how it ends. The flags are in
 * flags.ts, what a session shows in terminal-view.ts, typing into it in interactive.ts, the
 * slash commands in slash.ts.
 *
 * ── Must drain before exiting ──
 * See agent/runner.ts. Exit without waiting for cleanup and the child processes bash
 * started get adopted by init and keep running.
 */
import { resolve } from "node:path"
import { loadAuth } from "../config/auth.ts"
import { configPath, hasOldDefault, ignoredRules, InvalidProviderTypeError, loadConfig, type Config } from "../config/config.ts"
import { hangupIgnored } from "../env/hangup.ts"
import { programName } from "../env/program.ts"
import { setReader } from "../env/reader.ts"
import { findWorkspaceRoot } from "../fs/workspace.ts"
import { parseRules } from "../permission/user-rules.ts"
import { forgetMachineModels, readEndpoint } from "../host/endpoint.ts"
import { inputLines, pipedText } from "../host/input.ts"
import { hostCommand, storedSession } from "../host/ops.ts"
import { TurnQueue } from "../host/queue.ts"
import { openSession } from "../host/session.ts"
import { skillCommands, skillTurn } from "../host/skill-command.ts"
import { Driver, LineWriter, ResultWriter } from "../host/stdio.ts"
import { ContextTooSmallError, finished, type HostOptions, type HostSession, SessionExistsError, SessionInUseError, UnknownSessionError } from "../host/types.ts"
import { setInterfaceLanguage, t, uiText } from "../i18n/index.ts"
import type { LLMRegistry } from "../llm/registry.ts"
import { buildRegistry, defaultModelSpec } from "../llm/setup.ts"
import { isReasoningEffort, type ModelInfo, type ModelRef, NoCredentialsError, UnknownModelError } from "../llm/types.ts"
import { VERSION } from "../update/release.ts"
import { sweepParkedBinary } from "../update/upgrade.ts"
import { describeError } from "../util/redact.ts"
import { captureWarnings } from "../util/warnings.ts"
import { AnswerStream } from "./answer-stream.ts"
import { setSkillChoices } from "./commands.ts"
import { parseFlags, refuse } from "./flags.ts"
import { boxed, piped } from "./interactive.ts"
import { Keyboard, terminalGone } from "./keyboard.ts"
import { manualSetupHint, onboard, repairInvalidProviderType } from "./onboard.ts"
import { performReset, type ResetTarget } from "./reset.ts"
import { pipedResumeTarget, restore, sessionChoices } from "./slash-history.ts"
import { expandOneShot, initCommand } from "./slash-project.ts"
import type { InteractiveDeps } from "./slash.ts"
import { authSubcommand, uninstallSubcommand, upgradeSubcommand } from "./subcommands.ts"
import { createTerminalView } from "./terminal-view.ts"
import { setTheme, theme } from "./theme.ts"

/**
 * How long to allow for shutdown once the terminal is gone.
 *
 * This isn't about "is it enough" — a normal shutdown finishes in a few hundred ms. It's
 * the fallback for the case where shutdown **can't finish**: with no terminal nobody can
 * see that it's stuck, so on timeout we leave anyway.
 */
const HANGUP_SHUTDOWN_MS = 3_000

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

  const parsed = parseFlags(argv)
  if (typeof parsed === "number") return parsed
  const { flags, outputFormat, driven, newSession, resume, fork, maxTurns, startMode } = parsed

  const cwd = flags.cwd ? resolve(flags.cwd) : process.cwd()
  const root = findWorkspaceRoot(cwd)
  const lines = driven || flags["endpoint-stdin"] === true ? inputLines(process.stdin, () => { process.stderr.write("A line on stdin was too long and was ignored.\n") }) : undefined
  /** One prompt, whichever way it comes in and whatever form the answer has */
  const oneShot = !driven && (flags.prompt !== undefined || outputFormat !== "text")
  setReader(driven || outputFormat !== "text" ? "program" : oneShot ? "shell" : "prompt")
  /**
   * Whether we can ask the user something right now.
   *
   * Both ends must be terminals: if stdin isn't, nobody can answer (the `echo … | alfa`
   * path); if stdout isn't, the question can't be seen (output is going to a pipe or a
   * log). Same for -p — its contract is "run once, print, exit", and popping a prompt
   * midway would leave the calling script hanging.
   */
  const canPrompt = (): boolean => !oneShot && !lines && process.stdin.isTTY === true && process.stdout.isTTY === true
  // Usually a script whose variable is empty: going on in a new session would look like success
  if (resume === "" && !canPrompt()) return refuse("--resume needs a session id here, because nobody can choose from the list. --continue takes the latest session.")

  // ── Model ──
  let config: Config
  let auth
  for (;;) {
    try {
      config = loadConfig()
      auth = loadAuth()
      // Once more for this folder: `/etc` may be meant as that of the computer
      parseRules(config.permissions ?? {}, root)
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
  // A terminal session says it in its banner
  if ((driven || oneShot) && !startMode && hasOldDefault()) process.stderr.write(`${t.oldDefault(configPath())}\n`)
  const ignored = driven || oneShot ? ignoredRules([root, cwd]) : undefined
  if (ignored) process.stderr.write(`${t.ignoredRules(ignored, configPath())}\n`)

  if (lines && flags["endpoint-stdin"] === true) {
    try {
      const endpoint = readEndpoint((await lines.next()).value ?? undefined, config, flags.model)
      forgetMachineModels()
      config = endpoint.config
      auth = endpoint.auth
      flags.model = endpoint.spec
    } catch (error) {
      process.stderr.write(theme.red(`${describeError(error)}\n`))
      process.stdin.destroy()
      return 1
    }
  }
  const ownAuth = flags["endpoint-stdin"] === true ? auth : undefined
  let registry = buildRegistry({ config, auth })
  let spec = flags.model ?? defaultModelSpec({ config, auth })
  /** A person is told the command. A program gets a word it knows: it has a page of its own for this */
  const notConfigured = (why: string, more = ""): number => {
    if (driven || outputFormat !== "text") process.stderr.write(`not_configured: ${why}\n`)
    else process.stderr.write(theme.red(`${why}\n`) + (more ? theme.dim(`\n${more}`) : ""))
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
    if (!canPrompt()) return notConfigured(uiText("No model is set up yet.", "尚未设置模型。", "モデルがまだ設定されていません。"), manualSetupHint())
    const result = await onboard("no-model")
    if (!result.spec) {
      if (!result.hinted) process.stdout.write(manualSetupHint(true))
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
    model = modelNamed(registry, spec)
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
          model = modelNamed(registry, spec)
        } else {
          if (!result.hinted) process.stdout.write(manualSetupHint(true))
          return result.cancelled ? 0 : 1
        }
      } else {
        // The other messages name a command or the providers there are
        return notConfigured(error.message, error instanceof UnknownModelError && error.known.length === 0 ? manualSetupHint() : "")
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
      process.stderr.write(theme.red(`${describeError(error)}\n`))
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
  const terminal = createTerminalView({
    config, root, oneShot, live: !oneShot && isTTY, keepNotices: canPrompt(),
    reasoning: flags.reasoning === true, markdown: flags["no-markdown"] !== true, interrupt: () => host.interrupt(),
  })
  const { region, renderer, view, reply, receipt } = terminal
  const answer = new AnswerStream(process.stdout, (text) => { renderer.newlineIfNeeded(); renderer.write(`${text}\n`) }, {
    terminal: process.stdout.isTTY === true, markdown: process.stdout.isTTY === true && flags["no-markdown"] !== true,
  })
  let host: HostSession
  try {
    host = await openSession(options, oneShot ? { ...view, event: (event) => { if (!answer.take(event)) view.event(event) } } : view)
  } catch (error) {
    if (!(error instanceof SessionInUseError || error instanceof ContextTooSmallError || error instanceof SessionExistsError)) throw error
    process.stderr.write(theme.red(`${error.message}\n`))
    return 1
  }

  let beforeClose: (() => void) | undefined
  /** Holder of stdin in interactive mode. Absent in -p and pipe modes. */
  let keyboard: Keyboard | undefined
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

  /** With the reader of a pipe, not only on the way there */
  const written = (): Promise<void> => new Promise((resolve) => process.stdout.write("", () => resolve()))
  /** The time-boxed shutdown. The store may be held by a turn's unfinished write */
  const shutdownSoon = async (): Promise<void> => {
    const forced = new Promise<void>((resolve) => setTimeout(resolve, HANGUP_SHUTDOWN_MS).unref?.())
    await Promise.race([shutdown().then(written), forced])
  }
  /**
   * SIGTERM, SIGINT and the closed terminal, in every mode. The default action ends only
   * this process: a background job, a subagent's command and the MCP servers all stayed
   * behind, adopted by init, with their ports still taken.
   *
   * ⚠ A listener replaces the default "terminate", so it must exit itself. 128 + signal is
   *   what a shell reports for a killed process.
   */
  const onSignal = (code: number): void => { beforeClose?.(); void shutdownSoon().finally(() => process.exit(code)) }
  if (!oneShot || !hangupIgnored()) process.on("SIGHUP", () => onSignal(129))
  process.on("SIGTERM", () => onSignal(143))
  process.on("SIGINT", () => onSignal(130))

  // ── One-shot mode ──
  if (oneShot) {
    beforeClose = () => answer.end()
    // `alfa -p … | head`: nobody reads on. 128 + SIGPIPE, as for any program in a pipe
    process.stdout.on("error", () => void shutdownSoon().finally(() => process.exit(141)))
    // The run is over with the last answer, so nothing is compacted behind it
    const queue = new TurnQueue(host, {}, { compactWhenIdle: false })
    const asked = expandOneShot(prompt, { root, receipt, reply })
    queue.submit(await skillTurn(host.skillSet(), asked) ?? { text: asked })
    const result = await queue.drain()
    answer.end()
    await shutdown()
    await written()
    return result.interrupted ? 130 : finished(result) ? 0 : 1
  }

  // ── Interactive mode ──
  setSkillChoices(() => skillCommands(host.skillSet()))
  keyboard = new Keyboard()
  terminal.setKeyboard(keyboard)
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
    ...host, ...terminal.deps,
    notices: { staleSessions: 0 },
    reset: (targets) => {
      pendingReset = targets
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

const modelNamed = (registry: LLMRegistry, spec: string): { spec: string; ref: ModelRef; info: ModelInfo } => {
  const { info } = registry.resolve(spec)
  return { spec, ref: info.ref, info }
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
    process.stderr.write(theme.red(`${programName()}: ${describeError(error)}\n`))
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
