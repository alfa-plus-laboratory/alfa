/**
 * What a session shows and asks, on a terminal: the HostView of the interactive box, of `-p`
 * and of a pipe.
 */
import type { UIEvent } from "../agent/events.ts"
import { readableByOthers } from "../config/auth.ts"
import type { Config } from "../config/config.ts"
import type { HostView, Notice } from "../host/types.ts"
import { t, uiText } from "../i18n/index.ts"
import { compact as compactNumber } from "../util/format.ts"
import { Activity } from "./activity.ts"
import { ask } from "./ask.ts"
import { setModelChoices } from "./commands.ts"
import { type ApprovalDraft, confirm } from "./confirm.ts"
import { Keyboard } from "./keyboard.ts"
import { LiveRegion } from "./live.ts"
import { commandLines, Renderer } from "./render.ts"
import type { InteractiveDeps } from "./slash.ts"
import { theme } from "./theme.ts"

/**
 * The terminal's view of the session: where its output, its questions and its receipts go.
 * The interactive box fills in what only it has (keyboard, busy indicator, resize).
 */
export function createTerminalView({ config, root, oneShot, live, keepNotices, reasoning, markdown, interrupt }: {
  config: Config
  root: string
  /** One prompt, whose answer alone may be on stdout */
  oneShot: boolean
  /** Whether an area at the bottom may be redrawn */
  live: boolean
  /** Hold back what is said before there is a banner; `deps.sayEarly` prints it */
  keepNotices: boolean
  /** Stream the thinking in full, whatever is saved */
  reasoning: boolean
  markdown: boolean
  /** Stop the turn */
  interrupt: () => void
}) {
  // -p / pipe mode gets no live area: output mostly goes to a pipe or log, and cursor
  // control sequences would only pollute it
  /**
   * Filled in by Shell in interactive mode: a resize must re-lay-out the input box at the
   * new width, not redraw it as-is
   */
  let onResize: (() => void) | undefined
  const region = new LiveRegion({
    enabled: live,
    // stdout of a one-shot run is for the answer alone
    ...(oneShot ? { output: process.stderr } : {}),
    onResize: () => onResize?.(),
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
    reasoning: reasoning ? "full" : oneShot || process.stdout.isTTY !== true ? "off" : (config.appearance?.reasoning ?? "preview"),
    root,
    // Same line of judgment as color: if output goes into a pipe, everything stays raw.
    // Bold and bullets are noise to downstream programs, and stuffing -p output into
    // scripts is a real use
    markdown: markdown && process.stdout.isTTY === true,
    // Speaker labels are for humans. Output from -p and pipes gets eaten by other
    // programs, and one more `◆ agent` line is one more line of noise downstream must
    // filter
    speakers: !oneShot && process.stdout.isTTY === true,
  })
  /**
   * The live-area end. Filled in by Shell in interactive mode; a no-op in the other modes
   * — so assembling the loop doesn't need to know which mode we're in.
   */
  const ui: InteractiveDeps["ui"] = {
    preview(_label: string, _text: string): void {},
    clearPreview(): void {},
    writing: () => false,
  }
  /** The UI's busy indicator. Filled in by the shell, for compaction: see compacting */
  let setBusy: ((busy: boolean) => void) | undefined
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
    })).then((decision) => {
      // Without a word about what was wrong the model would only guess again
      if (request.cause === "plan" && decision === "reject") interrupt()
      return decision
    })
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
  const receipt = (line: string): void => renderer.notice(line)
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
  let early: Notice[] | undefined = keepNotices ? exposed ? [{ tone: "warn", mark: "⌁", text: exposed }] : [] : undefined
  const activity = new Activity()
  const compacting = (event: Extract<UIEvent, { type: "compaction.start" | "compaction.end" }>): void => {
    // Mid-turn the turn already holds busy; dropping it here would show an idle box while the
    // turn carries on
    if (!event.midTurn) setBusy?.(event.type === "compaction.start")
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
    writing: () => ui.writing(),
    // Which models `/model` lists on tab
    modelsChanged: setModelChoices,
  }

  return {
    region, renderer, view, reply, receipt,
    setKeyboard: (one: Keyboard): void => { keyboard = one },
    /** The part of the interactive session's deps that belongs to the screen */
    deps: {
      renderer, region, ui, activity, modal, receipt, reply,
      setBusy: (busy) => setBusy?.(busy),
      onBusy: (handler) => { setBusy = handler },
      onResize: (handler) => {
        onResize = handler
      },
      sayEarly: () => {
        for (const one of early?.splice(0) ?? []) receipt(noticeLine(one))
        early = undefined
      },
      setApprovalDraft: value => { approvalDraft = value },
      asCommand: async (run) => {
        const outer = command
        command = { first: true }
        try { return await run() } finally { command = outer }
      },
    } satisfies Partial<InteractiveDeps>,
  }
}
