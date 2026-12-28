/**
 * ToolContext construction.
 *
 * ask / onProgress are injected by the layer above (CLI); the tool layer only sees the
 * interface — so switching to non-interactive mode (-p one-shot runs) or to a TUI later
 * doesn't change a single line in the tools.
 */
import type { Answer, AskInput, PlanDecision, Question, ToolContext } from "./types.ts"

/** What belongs to one call. The host hands in the functions that need the call id, and gets it filled in */
type PerCall = "messageID" | "callID" | "abortSignal" | "ask" | "askRules" | "inquire" | "exitPlan" | "onProgress" | "metadata"

export interface ToolContextDeps extends Omit<ToolContext, PerCall> {
  ask(input: AskInput): Promise<void>
  askRules?(input: AskInput): Promise<void>
  /** Not wired = no UI on this path, see tool/ask.ts */
  inquire?(question: Question): Promise<Answer>
  /** The call is named so the question lands on its card */
  exitPlan?(plan: string, callID: string): Promise<PlanDecision>
  onProgress(callID: string, text: string): void
  onMetadata(callID: string, patch: Record<string, unknown>): void
}

/**
 * The call id is filled in here rather than passed by the tools: they shouldn't care how the
 * UI matches a question or an output to its card (see AskInput.callID in types.ts).
 */
export function createToolContext(
  { ask, askRules, inquire, exitPlan, onProgress, onMetadata, ...rest }: ToolContextDeps,
  call: { messageID: string; callID: string; abortSignal: AbortSignal },
): ToolContext {
  const { callID } = call
  return {
    ...rest,
    ...call,
    ask: (input) => ask({ ...input, callID }),
    ...(askRules ? { askRules: (input: AskInput) => askRules({ ...input, callID }) } : {}),
    onProgress: (text) => onProgress(callID, text),
    metadata: (patch) => onMetadata(callID, patch),
    ...(inquire ? { inquire: (question: Question) => inquire({ ...question, callID }) } : {}),
    ...(exitPlan ? { exitPlan: (plan: string) => exitPlan(plan, callID) } : {}),
  }
}
