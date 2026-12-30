/**
 * How long a request is before anybody has counted it. Only used to leave room for the reply,
 * and corrected by the server's own count of the request before (ServerFacts.tokenRatio).
 */
import { IMAGE_TOKENS } from "../agent/context.ts"
import type { ToolDef } from "../tool/types.ts"
import { schemaOf } from "./tool-call.ts"
import type { LLMRequest } from "./types.ts"
import { DENSE_CHARS, estimateTokens } from "../util/tokens.ts"

const PER_MESSAGE = 6

export function estimatePrompt(request: Pick<LLMRequest, "system" | "messages" | "tools">): number {
  let tokens = 0
  for (const text of request.system) tokens += estimateTokens(text)
  for (const def of request.tools) tokens += toolSize(def)
  for (const message of request.messages) {
    tokens += PER_MESSAGE
    if (typeof message.content === "string") { tokens += estimateTokens(message.content); continue }
    for (const part of message.content) {
      if ("output" in part) tokens += estimateTokens(part.output, DENSE_CHARS)
      else if (part.type === "tool-call") tokens += estimateTokens(JSON.stringify(part.input) ?? "", DENSE_CHARS)
      else if (part.type === "file") tokens += IMAGE_TOKENS
      else tokens += estimateTokens(part.text)
    }
  }
  return tokens
}

const schemaSizes = new WeakMap<ToolDef<any>, number>()

function toolSize(def: ToolDef<any>): number {
  let size = schemaSizes.get(def)
  if (size === undefined) schemaSizes.set(def, (size = estimateTokens(JSON.stringify(schemaOf(def) ?? {}), DENSE_CHARS)))
  return size + estimateTokens(typeof def.description === "function" ? def.description() : def.description, DENSE_CHARS)
}
