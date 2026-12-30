/** A session somebody types into: with a box at the bottom of a terminal, or line by line from a pipe. */
import { isAbsolute, join } from "node:path"
import { loadConfig, rememberPermission, saveConfig } from "../config/config.ts"
import { displayPath, saveClipboardImage, saveDataImages } from "../host/attachments.ts"
import { inputLines } from "../host/input.ts"
import { TurnQueue } from "../host/queue.ts"
import { trustConcernNote } from "../host/trust.ts"
import { t, uiText } from "../i18n/index.ts"
import { aggregateCacheDiagnostics } from "../llm/cache/index.ts"
import { sandboxBlocked, sandboxBackend } from "../security/sandbox.ts"
import { killAll as killAllJobs } from "../tool/bash/jobs.ts"
import { describeError } from "../util/redact.ts"
import { dataDir } from "../util/xdg.ts"
import { turnReceipt } from "./activity.ts"
import { banner, noticeUpdate } from "./banner.ts"
import { brandMark, clearInteractiveViewport } from "./brand.ts"
import { debuggerMenu } from "./debugger.ts"
import { Editor } from "./editor.ts"
import { footerLines } from "./footer.ts"
import { type Form, terminalForm } from "./form.ts"
import { appendHistory, loadHistory, trimHistory } from "./history.ts"
import { Keyboard } from "./keyboard.ts"
import { FileIndex } from "./mentions.ts"
import { pickSession } from "./picker.ts"
import { pinnedRows } from "./pinned.ts"
import { userLines } from "./render.ts"
import { sandboxStartupMessage } from "./sandbox-message.ts"
import { InputCancelled } from "./secret-input.ts"
import { settings } from "./settings.ts"
import { Shell } from "./shell.ts"
import { CLEAN_HISTORY_DAYS, restore, resumeCommand, sessionChoices } from "./slash-history.ts"
import { expanded, type InteractiveDeps, isLiveCommand, slashCommand, type SlashOutcome } from "./slash.ts"
import { currentTheme, setTheme, theme, type ThemeName } from "./theme.ts"
import { Tips } from "./tips.ts"
import { firstFolderReview } from "./trust.ts"

/**
 * The single-column terminal host. Model, context and working directory stay below the
 * input box; pickers share the keyboard stack.
 */
export async function boxed(deps: InteractiveDeps, keyboard: Keyboard): Promise<number> {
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
  const sandboxNotice = sandboxStartupMessage({ preference: deps.access.sandboxEnabled, active: deps.access.sandboxActive, backend: sandboxBackend(deps.access.root), blocked: sandboxBlocked(deps.access.root) })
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
      const saved = await saveClipboardImage(join(dataDir(), "clipboard"), deps.root)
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
    } catch (error) { if (!(error instanceof InputCancelled)) deps.reply(describeError(error)) }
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
          state: () => ({ sandbox: deps.access.sandboxEnabled, limit: deps.models.limit(), model: deps.spec(), classifier: deps.models.classifier(), classifierOff: !deps.models.classifierEnabled(), permission: deps.gate.permissionMode, trust: deps.trust.state(), interface: deps.language.interface, reply: deps.language.reply, check: deps.check.enabled(), thinking: deps.thinking() ?? deps.models.thinksUnasked(), effort: deps.effort(), agentflow: deps.agentflow(), autoCompact: deps.autoCompact(), theme: currentTheme(), toolOutput, animation, reasoning: reasoningDisplay }),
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
    } catch (error) { if (!(error instanceof InputCancelled)) deps.reply(describeError(error)) }
    finally { deps.onResize(() => shell.paint()); shell.paint() }
  }
  deps.setApprovalDraft({ editor, restore: () => shell.paint() })
  deps.onBusy((busy) => shell.setBusy(busy))
  deps.ui.preview = (label, text) => shell.setPreview(label, text)
  deps.ui.clearPreview = () => shell.clearPreview()
  deps.ui.writing = () => shell.writing()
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
      deps.reply(describeError(error))
      return true
    })).finally(() => shell.paint())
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
      deps.reply(describeError(error))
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
export async function piped(deps: InteractiveDeps): Promise<number> {
  banner(deps)
  const sandboxNotice = sandboxStartupMessage({ preference: deps.access.sandboxEnabled, active: deps.access.sandboxActive, backend: sandboxBackend(deps.access.root), blocked: sandboxBlocked(deps.access.root) })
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
    failed: (error) => deps.reply(describeError(error)),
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
