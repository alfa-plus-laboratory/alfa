/** What a tool can reach and ask for while it runs, put together from the parts of a session. */
import { contextReport, type ContextReport } from "../agent/context.ts"
import type { SubagentJobs } from "../agent/subagent.ts"
import type { PermissionGate } from "../permission/gate.ts"
import { runsFreely } from "../permission/mode.ts"
import { skillCatalogue } from "../prompt/skills.ts"
import type { AccessManager } from "../security/access.ts"
import { runtimeSnapshot } from "../security/runtime.ts"
import type { SshHostAccess } from "../security/ssh-access.ts"
import { runSsh } from "../security/ssh.ts"
import type { CheckpointStore } from "../session/checkpoint-store.ts"
import { messageOfChange } from "../session/checkpoint-turn.ts"
import type { Store } from "../session/store.ts"
import { createToolContext } from "../tool/context.ts"
import { MORE_TOOLS } from "../tool/more_tools.ts"
import type { PlanNudge } from "../tool/todo.ts"
import type { Question } from "../tool/types.ts"
import type { createMessages } from "./session-messages.ts"
import type { SessionModels } from "./session-models.ts"
import type { createPrompt } from "./session-prompt.ts"
import type { HostView } from "./types.ts"

/**
 * The context for one tool call. **Shared by the main agent and subagents.**
 *
 * There are only three differences, each for a reason:
 *   ① A subagent has no inquire and no agents — it can't ask the user, and can't
 *      dispatch anyone further (see the agent/subagent.ts file header). Withholding a
 *      capability beats granting it and then blocking: the model won't call a tool it
 *      can't see, while a blocked call takes a whole turn to find out it was wasted
 *   ② Progress isn't pushed to the live preview — that follows **the turn you're
 *      watching**, and background tool output squeezing in would only make it look
 *      like the main agent went off track
 *   ③ Context reports are computed per session — when a subagent asks "how much do I
 *      have left", the answer is of course its own window
 *
 * The gatekeeper is **the same one**: the same rule table, the same "don't ask again".
 * Background isn't a back door around authorization; it just doesn't stand there
 * waiting.
 */
export function createToolContexts({ view, cwd, root, session, store, checkpoints, access, sshAccess, gate, models, prompt, subagents, messages, planNudge, toolNames, turnSignal, measure }: {
  view: HostView
  cwd: string
  root: string
  session: { readonly id: string }
  store: Store
  checkpoints: CheckpointStore
  access: AccessManager
  sshAccess: SshHostAccess
  gate: PermissionGate
  models: SessionModels
  prompt: ReturnType<typeof createPrompt>
  subagents: SubagentJobs
  messages: ReturnType<typeof createMessages>
  planNudge: PlanNudge
  /** The names of the calls that run, by their id */
  toolNames: ReadonlyMap<string, string>
  turnSignal: () => AbortSignal | undefined
  /** The main conversation as the gauge has it */
  measure: () => ContextReport
}) {
  const { visibleSkills, subagentTools, subagentSystem } = prompt
  return (
    sessionID: string,
    call: { messageID: string; callID: string; abortSignal: AbortSignal },
    options: { subagent?: string } = {},
  ) => {
    // A subagent's changes are undone with the turn that sent it out
    const owner = (options.subagent && subagents.parentOf(options.subagent)) || session.id
    const kept = new Set<string>()
    return createToolContext(
      {
        checkpoint: async (path) => {
          const message = messageOfChange(store, owner, options.subagent ? sessionID : undefined)
          if (message === undefined) return
          kept.add(path)
          await checkpoints.keep(owner, message, path)
        },
        access,
        runtime: () => runtimeSnapshot(access, gate.dontAsk ? "dontAsk" : gate.permissionMode, sshAccess.list(), models.api.classifierEnabled()),
        ssh: async (input, signal, onProgress) => {
          // In every mode: rules and plan mode are settled there. Outside auto and bypass the
          // host itself is asked about after it, see SshHostAccess
          await gate.ask({ permission: "ssh", patterns: [input.host], metadata: { ...input, workdir: cwd, ...(options.subagent ? { job: options.subagent } : {}) }, signal, callID: call.callID, sessionID })
          return runSsh(input, { access: sshAccess, auto: () => runsFreely(gate.permissionMode), prompt: request => gate.put({ ...request, callID: call.callID }), signal, cwd, onProgress, ...(options.subagent ? { owner: options.subagent } : {}) })
        },
        cwd,
        root,
        sessionID,
        // A request from the background must say who wants it: a box pops up while the
        // user is talking to the main agent, and without naming which subagent it's from,
        // what they see is something they never asked anyone to do requesting permission
        ask: (input) =>
          gate.ask(
            options.subagent
              ? {
                  ...input,
                  metadata: { ...input.metadata, job: options.subagent },
                  // When it dies, this box should go away. See AskInput.signal
                  signal: call.abortSignal,
                  sessionID,
                }
              : { ...input, signal: call.abortSignal, sessionID },
          ),
        ...(options.subagent
          ? { owner: options.subagent, messenger: messages.childMessenger(options.subagent) }
          : {
              inquire: async (question: Question) => gate.canAsk ? view.ask(question, turnSignal()) : { kind: "unavailable" as const },
              exitPlan: (plan: string, callID: string) => gate.exitPlan(plan, { callID, signal: call.abortSignal }),
              agents: subagents, messenger: messages.mainMessenger, nudge: (id: string) => id === MORE_TOOLS ? undefined : planNudge.after(id) }),
        onProgress: options.subagent
          ? () => {}
          : (callID, text) => view.progress?.(callID, toolNames.get(callID) ?? "running", text),
        // The tools report the path once the file is written, and again with their result
        onMetadata: (_callID, patch) => {
          const path = patch["filePath"]
          if (typeof path === "string" && kept.has(path)) checkpoints.wrote(owner, path)
        },
        // recall's source: this session's whole record, compacted turns included. Read live
        // — the turn in progress is part of what it may look up
        history: () => store.listAll(sessionID),
        // The same object as the catalogue in system; see skills in session.ts
        skills: () => visibleSkills(),
        mayRead: (path, real) => gate.mayRead(path, real),
        // The tool the model uses to look at its own context (see tool/context-window.ts).
        // Computed live — it's asked **in the middle** of a turn, and that turn has already
        // stuffed quite a lot into the window.
        // ★ The main session's copy goes through the same measure() as the gauge in the
        //   UI; compute it separately on each side and sooner or later you get "it says
        //   there's plenty of room, while the status line is red"
        context: () =>
          options.subagent
            ? toContextView(
                contextReport({
                  history: store.listAll(sessionID),
                  system: subagentSystem(),
                  tools: subagentTools(),
                  skills: skillCatalogue(visibleSkills()),
                  info: models.current.info,
                }),
              )
            : toContextView(measure()),
      },
      call,
    )
  }
}

/**
 * Report → the shape the tool side understands (see ContextView in tool/types.ts).
 *
 * The tool layer doesn't know ContextReport, and shouldn't — it's the main loop's ledger,
 * which also holds things like ratio / limitSource that only the UI has use for.
 */
function toContextView(report: ContextReport): {
  used: number
  budget: number
  limit: number
  estimated: boolean
  messages: number
  folded: number
  slices: Array<{ key: string; tokens: number }>
} {
  return {
    used: report.used,
    budget: report.budget,
    limit: report.limit,
    estimated: report.estimated,
    messages: report.messages,
    folded: report.folded,
    slices: report.slices,
  }
}
