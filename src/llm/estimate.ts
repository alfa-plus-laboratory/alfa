/**
 * How long a request is before anybody has counted it. Only used to leave room for the reply,
 * and corrected by the server's own count of the request before (ServerFacts.tokenRatio).
 */
import { estimateTokens, IMAGE_TOKENS } from "../agent/context.ts"
import type { ToolDef } from "../tool/types.ts"
import { schemaOf } from "./tool-call.ts"
import type { LLMRequest } from "./types.ts"

/** Code, numbers and paths take more tokens than prose: 3.1 characters each instead of 3.6 */
const DENSE = 3.6 / 3.1
const PER_MESSAGE = 6

export function estimatePrompt(request: Pick<LLMRequest, "system" | "messages" | "tools">): number {
  let prose = 0, dense = 0, fixed = 0
  for (const text of request.system) prose += estimateTokens(text)
  for (const def of request.tools) dense += toolSize(def)
  for (const message of request.messages) {
    fixed += PER_MESSAGE
    if (typeof message.content === "string") { prose += estimateTokens(message.content); continue }
    for (const part of message.content) {
      if ("output" in part) dense += estimateTokens(part.output)
      else if (part.type === "tool-call") dense += estimateTokens(JSON.stringify(part.input) ?? "")
      else if (part.type === "file") fixed += IMAGE_TOKENS
      else prose += estimateTokens(part.text)
    }
  }
  return Math.ceil(prose + dense * DENSE + fixed)
}

const schemaSizes = new WeakMap<ToolDef<any>, number>()

function toolSize(def: ToolDef<any>): number {
  let size = schemaSizes.get(def)
  if (size === undefined) schemaSizes.set(def, (size = estimateTokens(JSON.stringify(schemaOf(def) ?? {}))))
  return size + estimateTokens(typeof def.description === "function" ? def.description() : def.description)
}
