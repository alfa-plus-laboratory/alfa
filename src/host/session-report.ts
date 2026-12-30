/** What `--report` writes when a session closes: what the run took, in tokens and time. */
import { writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { billedFromHistory } from "../agent/tokens.ts"
import { aggregateCacheDiagnostics } from "../llm/cache/index.ts"
import { OPENAI_CACHE_RULES } from "../llm/cache/openai.ts"
import { CACHE_ADAPTERS } from "../llm/cache/protocols.ts"
import { aggregateExecutionUsage } from "../llm/execution-usage.ts"
import type { UsageRecord } from "../llm/usage.ts"
import type { AccessManager } from "../security/access.ts"
import { sandboxStatus } from "../security/sandbox.ts"
import type { JobSnapshot } from "../tool/background.ts"

export function writeReport(path: string, { model, sessionID, started, approvals, interruptions, records, subagents, access }: {
  model: string
  sessionID: string
  /** When the program began to open the session */
  started: number
  approvals: number
  interruptions: number
  records: UsageRecord[]
  subagents: readonly JobSnapshot[]
  access: AccessManager
}): void {
  writeFileSync(resolve(path), JSON.stringify({
    version: 1, model, sessionID,
    elapsedMs: Date.now() - started, approvals, interruptions,
    requests: records,
    execution: aggregateExecutionUsage(records),
    cache: {
      ...aggregateCacheDiagnostics(records.flatMap(record => record.cache ? [record.cache] : [])),
      adapter: OPENAI_CACHE_RULES,
      adapters: CACHE_ADAPTERS,
      unsupportedOrUncapturedRequests: records.filter(record => !record.cache).length,
      scope: "Responses, Chat Completions and Anthropic requests captured in this invocation only. Unknown token ceilings and TTL remain null/uncertain; segment matching is not token LCP.",
    },
    tokens: billedFromHistory(records.map(record => ({ parts: [{ type: "step-finish", tokens: record.tokens }] }))),
    subagents: subagents.map(j => ({ id: j.id, input: j.tokensIn ?? null, output: j.tokensOut ?? null })),
    apiCostUSD: null, costNote: "No provider prices configured; token counts are reported, not a fabricated dollar amount.",
    tokenScope: "Invocation only, including main, subagents, titles and compaction. Requests without usage have unknown cost.",
    sandbox: sandboxStatus(access),
  }, null, 2) + "\n", { mode: 0o600 })
}
