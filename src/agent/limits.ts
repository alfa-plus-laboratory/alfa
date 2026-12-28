/**
 * What a context window allows: the one place that turns its size into numbers.
 *
 * The caps used to be constants chosen for 200k windows, each in its own file. In a 32k
 * window a single read could fill what was left, and the reserve for compaction was larger
 * than the window.
 */
import { PRODUCT } from "../env/program.ts"
import { uiText } from "../i18n/index.ts"
import type { ModelInfo, ServerKind } from "../llm/types.ts"

export interface ContextLimits {
  context: number
  /** Thinking, text and tool arguments of one reply. Never more than what is configured */
  maxOutput: number
  /** Prompt tokens at which history is relieved. 0 = nothing is left to work with, don't try */
  compactAt: number
  /** Tokens kept word for word behind a compaction */
  keepRecent: number
  summaryTokens: number
  /** For any one tool result, on top of the tool's own caps */
  toolResultTokens: number
  read: { lines: number; bytes: number }
  bash: { lines: number; bytes: number }
  grep: { matches: number; lineChars: number }
  globFiles: number
  /** For each instruction file */
  instructionBytes: number
}

/** Below this the system prompt, one tool result and a reply don't fit together */
export const MIN_CONTEXT = 16_384

/** How each kind of server is started with a window there is room to work in */
export const LARGER_WINDOW: Partial<Record<ServerKind, string>> = {
  "llama.cpp": "llama-server -c 32768",
  ollama: "OLLAMA_CONTEXT_LENGTH=32768 ollama serve",
  lmstudio: "lms load <model> --context-length 32768",
  vllm: "vllm serve <model> --max-model-len 32768",
  sglang: "python -m sglang.launch_server --model-path <model> --context-length 32768",
}

/** A sentence for the user if the model's window can't hold a session at all */
export function windowTooSmall(spec: string, info: Pick<ModelInfo, "limit" | "limitSource" | "server">): string | undefined {
  const { limit: { context }, limitSource, server } = info
  if (context >= MIN_CONTEXT) return undefined
  const how = limitSource === "server" && server ? LARGER_WINDOW[server] : undefined
  return uiText(
    `${spec} has a context window of ${context} tokens. ${PRODUCT} needs at least ${MIN_CONTEXT}.`,
    `${spec} 的上下文窗口为 ${context} tokens，${PRODUCT} 至少需要 ${MIN_CONTEXT}。`,
    `${spec} のコンテキストウィンドウは ${context} トークンです。${PRODUCT} には ${MIN_CONTEXT} 以上が必要です。`,
  ) + (limitSource === "server" ? uiText(" Start the server with a larger one", "请用更大的窗口启动服务器", "より大きなウィンドウでサーバーを起動してください") + (how ? uiText(`: ${how}`, `：${how}`, `：${how}`) : uiText(".", "。", "。")) : "")
}

/** From here on the numbers are the ones alfa always had */
const HOSTED_CONTEXT = 200_000

type Caps = Omit<ContextLimits, "context" | "compactAt">
const KB = 1024

/** Largest first. The round numbers are decimal: a "32k" window is 32,000 for some servers and 32,768 for others */
const TIERS: ReadonlyArray<{ from: number; caps: Caps }> = [
  { from: 128_000, caps: { maxOutput: 16_384, toolResultTokens: 8_000, keepRecent: 16_000, summaryTokens: 3_000, read: { lines: 800, bytes: 22 * KB }, bash: { lines: 600, bytes: 28 * KB }, grep: { matches: 100, lineChars: 300 }, globFiles: 100, instructionBytes: 16 * KB } },
  { from: 64_000, caps: { maxOutput: 10_240, toolResultTokens: 5_000, keepRecent: 10_000, summaryTokens: 2_000, read: { lines: 400, bytes: 14 * KB }, bash: { lines: 300, bytes: 16 * KB }, grep: { matches: 60, lineChars: 240 }, globFiles: 60, instructionBytes: 8 * KB } },
  { from: 32_000, caps: { maxOutput: 6_144, toolResultTokens: 3_000, keepRecent: 5_000, summaryTokens: 1_200, read: { lines: 200, bytes: 9 * KB }, bash: { lines: 150, bytes: 8 * KB }, grep: { matches: 40, lineChars: 200 }, globFiles: 40, instructionBytes: 4 * KB } },
  { from: 0, caps: { maxOutput: 4_096, toolResultTokens: 1_500, keepRecent: 2_500, summaryTokens: 800, read: { lines: 120, bytes: 4.5 * KB }, bash: { lines: 80, bytes: 4 * KB }, grep: { matches: 30, lineChars: 160 }, globFiles: 30, instructionBytes: 2 * KB } },
]

/**
 * toolResultTokens is above what any built-in tool returns within its own caps, so nothing
 * is cut that wasn't before.
 */
const HOSTED: Omit<Caps, "maxOutput"> = {
  toolResultTokens: 65_000, keepRecent: 12_000, summaryTokens: 11_000,
  read: { lines: 2_000, bytes: 50 * KB }, bash: { lines: 2_000, bytes: 50 * KB },
  grep: { matches: 100, lineChars: 2_000 }, globFiles: 100, instructionBytes: 32 * KB,
}

/** What the prompt estimate may be short by */
const MARGIN = 512

/** @param limit.compactAt relieve history earlier than the window alone would ask for */
export function contextLimits(limit: { context: number; output: number; compactAt?: number }): ContextLimits {
  const limits = windowLimits(limit)
  return limit.compactAt === undefined ? limits : { ...limits, compactAt: Math.min(limits.compactAt, limit.compactAt) }
}

function windowLimits(limit: { context: number; output: number }): ContextLimits {
  const { context } = limit
  if (context >= HOSTED_CONTEXT) return { ...HOSTED, context, maxOutput: limit.output, compactAt: Math.ceil(hostedBudget(limit) * AUTO_COMPACT_AT) }
  const { caps } = TIERS.find((tier) => context >= tier.from)!
  const maxOutput = Math.min(limit.output, caps.maxOutput)
  // What the next step can add at most still fits behind it: one capped result and a reply
  return { ...caps, context, maxOutput, compactAt: Math.max(0, context - maxOutput - caps.toolResultTokens - MARGIN) }
}

/**
 * Prompt tokens that count as a full window: **the gauge's 100%**.
 *
 * In a small window that is where history is relieved: everything behind it is spoken for.
 * From 200k up the gauge ends a tenth later, so the reminder and the compaction both come
 * before it reads full.
 */
export function usable(limit: { context: number; output: number; compactAt?: number }): number {
  if (limit.context < HOSTED_CONTEXT) return contextLimits(limit).compactAt
  return Math.min(hostedBudget(limit), limit.compactAt ?? Infinity)
}

/** At what fraction of the budget to act on our own. Above WARN_AT, so the user is told first */
const AUTO_COMPACT_AT = 0.9

/**
 * Left free for compaction itself. It sends a request of its own, which has to read the
 * history in: wait until the very limit and that request overflows too.
 */
export const COMPACTION_BUFFER = 20_000

/**
 * A large window leaves a tenth free. 50k out of 1M is as good as nothing: a single read can
 * eat it. A tenth of 200k on the other hand isn't enough for one compaction request.
 */
const HEADROOM = 0.1

function hostedBudget(limit: { context: number; output: number }): number {
  return Math.max(0, limit.context - Math.max(Math.ceil(limit.context * HEADROOM), limit.output + COMPACTION_BUFFER))
}
