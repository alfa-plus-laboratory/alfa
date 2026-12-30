/**
 * A loop whose model is a script. Its tools run through the same wrapping and the same tool
 * context as from the SDK, and like the SDK it runs them only behind "stop" and "tool-calls".
 */
import { z } from "zod"
import { Emitter, type UIEvent } from "../../src/agent/events.ts"
import { Loop, type LoopDeps, type RunInput, type RunResult } from "../../src/agent/loop.ts"
import { toLLMMessages } from "../../src/agent/to-model-messages.ts"
import type { LLMEvent, LLMRequest, ModelInfo } from "../../src/llm/types.ts"
import { newSessionID } from "../../src/session/id.ts"
import type { MessageWithParts } from "../../src/session/schema.ts"
import { Store } from "../../src/session/store.ts"
import type { ToolContext, ToolDef } from "../../src/tool/types.ts"

export const MODEL = { providerID: "p", modelID: "m" }
export const INFO: ModelInfo = { ref: MODEL, limit: { context: 32_768, output: 8_192 }, supportsThinking: false, promptTemplate: "default", cacheInInput: false }

export interface Reply {
  thinking?: string
  text?: string
  /** half = the arguments as far as they came */
  calls?: Array<{ tool: string; args?: unknown; half?: string }>
  finish?: string
  /** Refused, nothing else of it counts */
  error?: Error
  /** An error behind the reply */
  late?: Error
  /** Texts that broke off before this one, each followed by a restart */
  again?: string[]
  /** Prompt tokens it reports. Default 100 */
  prompt?: number
}

export interface Scripted {
  store: Store
  sessionID: string
  events: UIEvent[]
  requests: LLMRequest[]
  loop: Loop
  run(input?: Partial<RunInput>): Promise<RunResult>
  history(): MessageWithParts[]
  /** What the model reads as the result of each call, in order */
  results(): string[]
  recoveries(): string[]
  /** What the program said */
  notes(): string[]
}

export const tool = (id: string, execute: (args: any, ctx: ToolContext) => string | Promise<string>): ToolDef<any> => ({
  id, description: id, parameters: z.object({}).loose(),
  execute: async (args, ctx) => ({ title: id, output: await execute(args, ctx), metadata: { truncated: false } }),
})

/** @param script One reply per request; the last one again when it has run out */
export function scripted(script: Array<Reply | ((request: LLMRequest) => Reply)>, tools: ToolDef<any>[] = [], deps: Partial<LoopDeps> | ((base: { store: Store; emitter: Emitter<UIEvent>; sessionID: string }) => Partial<LoopDeps>) = {}, info: ModelInfo = INFO): Scripted {
  const store = new Store(":memory:"), sessionID = newSessionID(), events: UIEvent[] = [], requests: LLMRequest[] = []
  store.createSession(sessionID, "/tmp")
  const emitter = new Emitter<UIEvent>()
  emitter.on((event) => events.push(event))
  const loop = new Loop({
    store, emitter, info: () => info, tools: () => tools, system: () => ["SYSTEM"],
    makeToolContext: (call) => ({ cwd: "/tmp", root: "/tmp", sessionID, ...call, ask: async () => {}, onProgress: () => {}, metadata: () => {} }),
    stream(request) {
      const entry = script[Math.min(requests.length, script.length - 1)]!
      requests.push(request)
      return { info, events: play(typeof entry === "function" ? entry(request) : entry, request, requests.length) }
    },
    ...(typeof deps === "function" ? deps({ store, emitter, sessionID }) : deps),
  })
  const history = () => store.listAll(sessionID)
  return {
    store, sessionID, events, requests, loop, history,
    run: (input = {}) => loop.run({ sessionID, model: MODEL, text: "go", abortSignal: new AbortController().signal, ...input }),
    results: () => toLLMMessages(history(), { model: MODEL }).flatMap((message) => message.role === "tool" ? message.content.map((part) => part.output) : []),
    recoveries: () => events.flatMap((event) => event.type === "recovery" ? [`${event.kind} ${event.attempt}/${event.limit}`] : []),
    notes: () => history().flatMap((entry) => entry.info.role === "user" ? entry.parts.flatMap((part) => part.type === "text" && part.synthetic ? [part.text] : []) : []),
  }
}

async function* play(reply: Reply, request: LLMRequest, index: number): AsyncGenerator<LLMEvent> {
  if (reply.error) throw reply.error
  for (const text of reply.again ?? []) {
    yield* [{ type: "step-start" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", text }, { type: "restart" }] satisfies LLMEvent[]
  }
  yield { type: "step-start" }
  if (reply.thinking) {
    yield { type: "reasoning-start", id: "r" }
    for (let i = 0; i < reply.thinking.length; i += 200) yield { type: "reasoning-delta", id: "r", text: reply.thinking.slice(i, i + 200) }
    yield { type: "reasoning-end", id: "r" }
  }
  if (reply.text) {
    yield { type: "text-start", id: "t" }
    for (let i = 0; i < reply.text.length; i += 200) yield { type: "text-delta", id: "t", text: reply.text.slice(i, i + 200) }
    yield { type: "text-end", id: "t" }
  }
  const calls = (reply.calls ?? []).map((call, n) => ({ ...call, callID: `c${index}_${n}` }))
  for (const call of calls) {
    yield { type: "tool-call", callID: call.callID, tool: call.tool, input: call.half ?? call.args ?? {} }
    if (call.half) yield { type: "tool-error", callID: call.callID, tool: call.tool, error: "Invalid input: JSON parsing failed" }
  }
  const finish = reply.finish ?? (calls.length > 0 ? "tool-calls" : "stop")
  if (finish === "stop" || finish === "tool-calls") {
    yield* await Promise.all(calls.filter((call) => !call.half).map(async (call): Promise<LLMEvent> => {
      const about = { callID: call.callID, tool: call.tool }
      try {
        const context = request.makeToolContext({ callID: call.callID, abortSignal: request.abortSignal })
        const def = request.tools.find((one) => one.id === call.tool)!
        return { type: "tool-result", ...about, output: (await def.execute(call.args ?? {}, context)).output }
      } catch (error) { return { type: "tool-error", ...about, error: (error as Error).message } }
    }))
  }
  yield { type: "step-finish", finishReason: finish, tokens: { input: reply.prompt ?? 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } }
  if (reply.late) yield { type: "error", error: reply.late }
}
