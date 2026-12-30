/**
 * One turn of a session, from what the user said to how it ended, and what may be said
 * while it runs. Which turn comes next is the queue's business (host/queue.ts).
 */
import { basename, join } from "node:path"
import type { Emitter, UIEvent } from "../agent/events.ts"
import { isSettled, type Verdict } from "../agent/loop.ts"
import type { Runner } from "../agent/runner.ts"
import { liveHistory } from "../agent/to-model-messages.ts"
import { appendUserMessage, type Attachment } from "../agent/user-message.ts"
import { t, uiText } from "../i18n/index.ts"
import { errorKind } from "../llm/errors.ts"
import type { McpManager } from "../mcp/manager.ts"
import type { PermissionGate } from "../permission/gate.ts"
import { workspacePattern } from "../permission/pattern.ts"
import type { Store } from "../session/store.ts"
import { describeError } from "../util/redact.ts"
import { dataDir } from "../util/xdg.ts"
import { collectImages, hasDataImage, imageReferences, saveDataImages, type ImageProblem } from "./attachments.ts"
import type { SessionModels } from "./session-models.ts"
import type { createPrompt } from "./session-prompt.ts"
import type { SessionSettings } from "./session-settings.ts"
import type { HostOptions, HostSession, HostView, TurnInput, TurnOutcome } from "./types.ts"

/** The first request waits this long for servers still connecting. See McpManager.settled */
const MCP_PATIENCE_MS = 5_000

export function createTurns({ options, settings, models, view, store, emitter, session, runner, mcp, prompt, gate, titleSession, closing }: {
  options: HostOptions
  settings: SessionSettings
  models: SessionModels
  view: HostView
  store: Store
  emitter: Emitter<UIEvent>
  session: { readonly id: string }
  runner: Runner
  mcp: McpManager
  prompt: ReturnType<typeof createPrompt>
  gate: PermissionGate
  titleSession: HostSession["titleSession"]
  closing: () => boolean
}) {
  const { cwd } = options
  const notice: HostView["notice"] = (one) => view.notice(one)
  /**
   * The current turn's abort signal, handed along with every question so an interrupt
   * takes it down at once
   */
  let turnSignal: AbortSignal | undefined
  let interruptions = 0
  let awaitServers = true
  let stopWaiting: (() => void) | undefined
  /**
   * Read the images the user's line refers to (see host/attachments.ts) and say what was
   * attached — the line alone shows `@shot.png`, not whether shot.png got in.
   *
   * ★ A problem never blocks the turn: the text still goes, and the receipt says which
   *   image didn't. Refusing to send a whole question over one oversized screenshot would
   *   trade the user's words for our limit.
   */
  const attachImages = async (text: string): Promise<Attachment[]> => {
    if (imageReferences(text).length === 0) return []
    const { images, problems } = await collectImages(text, {
      cwd,
      // The rules alone: whoever names a file here wants it sent
      mayRead: (path) => gate.askRules({ permission: "read", patterns: [workspacePattern(path, options.root)], metadata: { filePath: path } }).then(() => true, () => false),
    })
    for (const image of images) {
      const line = t.imageAttached(image.filename, formatBytes(image.bytes), image.resized)
      notice({ tone: "info", mark: "⧉", text: line })
    }
    for (const problem of problems) {
      const line = problem.kind === "closed" ? t.imageClosed(basename(problem.path), gate.closedBy(problem.path) ?? "") : imageProblem(problem)
      notice({ tone: "warn", mark: "⌁", text: line })
    }
    // Kept even so: switching to a model that takes images later makes them visible, and
    // this one gets a note saying an image was there (see toModelMessages). False comes from
    // the configuration or from the server itself — the default is yes
    if (images.length > 0 && models.current.info.images === false) {
      const line = t.imageTextOnly(models.current.spec)
      notice({ tone: "warn", mark: "⌁", text: line })
    }
    return images.map((image) => ({ mediaType: image.mediaType, filename: image.filename, url: image.url }))
  }

  /**
   * No input = go on answering the unanswered message in history. That's how subagent reports
   * come in: a synthetic message, not a new user request
   */
  const runTurn = async (input?: TurnInput): Promise<TurnOutcome> => {
    let text = input?.text
    // The interactive box already did this on paste (ShellDeps.pasteText); -p and piped
    // input arrive here with the data: URL still in them
    if (text !== undefined) text = saveDataImages(text, join(dataDir(), "clipboard"))
    store.createSession(session.id, cwd)
    if (text !== undefined) void titleSession(session.id, store.getSession(session.id)?.preview || text)
    let stopped = false
    // Before the notes: what they say is fitted to the tools this session has, and the list of
    // tools stands from here on
    if (awaitServers) {
      awaitServers = false
      await Promise.race([mcp.settled(MCP_PATIENCE_MS), new Promise<void>((resolve) => { stopWaiting = () => { stopped = true; resolve() } })])
      stopWaiting = undefined
    }
    // ★ **Before** the user's message — reading down, it's "the switch was flipped, then they
    //   said this"; the other order would read as an extra demand attached to their message
    prompt.tellChanges(text !== undefined)
    view.turnStart?.()
    const attachments = [...(input?.attachments ?? []), ...(text !== undefined ? await attachImages(text) : [])]
    if (closing()) return { interrupted: true }
    const run = runner.start({
      sessionID: session.id,
      model: models.current.ref,
      ...(text !== undefined ? { text } : {}),
      ...(input?.id ? { clientID: input.id } : {}),
      ...(input?.context ? { background: [{ type: "text", text: input.context }] } : {}),
      ...(options.maxTurns !== undefined ? { maxSteps: options.maxTurns } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...settings.request(),
    })
    turnSignal = run.controller.signal
    // Interrupted before there was a turn: it still records what was asked, and stops there
    if (stopped) void runner.cancel(session.id)
    const outcome: TurnOutcome = {}
    try {
      const result = await run.promise
      outcome.verdict = result.verdict
      // ★ Images are sent by default (see ModelConfig.images), so a text-only endpoint
      //   fails every turn from the first image on — and its error rarely names the
      //   switch. Worded as "if" because the failure may be anything else; one extra line
      //   on a failed turn is cheap, a session stuck with no clue is not.
      if (result.error && models.current.info.images !== false && liveHistory(store.listAll(session.id)).messages.some((entry) => entry.parts.some((part) => part.type === "file"))) {
        const line = t.imageRejectedHint(models.current.spec)
        notice({ tone: "warn", mark: "⌁", text: line })
      }
      // The error event already put it on screen; callers need it for the exit code and to
      // not resume. Without it `-p` exited 0, and an unanswered history was sent again at once
      if (result.error) {
        outcome.error = describeError(result.error)
        outcome.errorKind = errorKind(result.error)
      }
      if (result.interrupted) {
        interruptions++
        outcome.interrupted = true
        notice({ tone: "warn", mark: "⌁", text: t.interrupted })
      }
      if (result.hitStepLimit) {
        outcome.hitStepLimit = true
        notice({ tone: "warn", mark: "⌁", text: t.stepLimit })
      }
      const why = verdictLine(result.verdict)
      if (why) notice({ tone: "warn", mark: "⌁", text: why })
    } catch (error) {
      outcome.error = describeError(error)
      outcome.errorKind = errorKind(error)
      notice({ tone: "bad", mark: "✗", text: outcome.error })
    } finally {
      turnSignal = undefined
    }
    return outcome
  }

  /** The message a rewind left as the last one. See HostSession.rewound */
  let heldAt: string | undefined

  /**
   * Whether history holds a message nobody has answered.
   *
   * The criterion is **shared** with the main loop (isSettled in agent/loop.ts) — write it
   * twice and sooner or later "the UI thinks it's answered, while the loop wants another
   * turn".
   */
  const hasUnanswered = (): boolean => {
    const history = store.listLive(session.id)
    return history.at(-1)?.info.id !== heldAt && !isSettled(history)
  }

  /**
   * A message the user slips in **while it's still running**, inserted into the current
   * session on the spot.
   *
   * ── Why not queue it until this turn ends ──
   * The main loop rereads the full history from the store every turn (see agent/loop.ts),
   * so the inserted message is seen at the **next turn boundary** — it may be reading its
   * third file just as the user says "never mind that, run the tests first". Queued, the
   * message would only take effect once it had finished the whole thing, which is exactly
   * what the user wanted to stop.
   *
   * ★ This path is **the same mechanism** as subagent reports (see session-inbox.ts); the
   *   only difference is a synthetic flag: a report isn't something the user said, while
   *   this is — it must show up in the scrollback and be recognized as
   *   the user's own words when resuming a session.
   *
   * ⚠ Slash commands don't take this path (the caller filters them out). `/clear` swaps
   *   the session, `/compact` folds history; touching them mid-run pulls the ground out
   *   from under it — those still queue and run after this turn ends.
   */
  const steer = ({ text, id, attachments, context }: TurnInput): boolean => {
    // A line that names images waits for its own turn: this is synchronous and reading
    // (maybe shrinking) them isn't, and a message the running turn sees at its next step
    // without its images would be answered as if there were none
    if (imageReferences(text).length > 0 || hasDataImage(text)) return false
    prompt.tellChanges(true)
    appendUserMessage(store, { sessionID: session.id, text, ...(id ? { clientID: id } : {}), ...(attachments ? { attachments } : {}), ...(context ? { background: [{ type: "text", text: context }] } : {}) }, emitter)
    return true
  }

  return {
    runTurn, steer, hasUnanswered,
    signal: () => turnSignal,
    interruptions: () => interruptions,
    /** Stop what comes before the turn itself: it still records what was asked */
    stopWaiting: (): void => stopWaiting?.(),
    /** What history ends with now needs no answer until something is added */
    hold: (): void => { heldAt = store.listLive(session.id).at(-1)?.info.id },
  }
}

/** Why the turn ended without an answer. undefined = it has one, or its own line was shown already */
function verdictLine(verdict: Verdict): string | undefined {
  switch (verdict) {
    case "empty": return uiText("stopped: the model gave no answer", "已停止：模型没有给出回答", "停止しました：モデルが回答を返しませんでした")
    case "truncated": return uiText("stopped: the reply was cut off by the output limit", "已停止：回复被输出上限截断", "停止しました：応答が出力上限で途切れました")
    case "loop": return uiText("stopped: the model kept making the same calls, or invalid ones", "已停止：模型一直重复相同或无效的调用", "停止しました：モデルが同じ呼び出し、または無効な呼び出しを繰り返しました")
    case "leaked-tool-call": return uiText(
      "stopped: the model's tool calls arrive as text. The server may need --jinja (llama.cpp) or --tool-call-parser (vLLM)",
      "已停止：模型的工具调用以文本形式返回。服务器可能需要 --jinja（llama.cpp）或 --tool-call-parser（vLLM）",
      "停止しました：ツール呼び出しがテキストで届きます。サーバーに --jinja（llama.cpp）または --tool-call-parser（vLLM）が必要な可能性があります",
    )
    default: return undefined
  }
}

/** 1.2 MB / 340 KB — for the attachment receipts, where exact bytes mean nothing */
function formatBytes(bytes: number): string {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1_000))} KB`
}

function imageProblem(problem: Exclude<ImageProblem, { kind: "closed" }>): string {
  if (problem.kind === "too-many") return t.imageTooMany(problem.limit)
  const name = basename(problem.path)
  return problem.kind === "not-image" ? t.imageNotImage(name) : t.imageTooLarge(name, formatBytes(problem.bytes))
}
