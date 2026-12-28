/**
 * What the classifier gets to see: the operation, and what the user has actually said.
 *
 * ★ The user's words are read from the session: the last few messages, the answers to the agent's
 *   questions, and the end of what the latest reply answers, labelled as the agent's. While it was
 *   only the last message, the yes to "should I delete it?" never arrived, and "go ahead" said
 *   nothing. Only what the user typed or picked counts as theirs; an agent that writes "the user
 *   approved this" into a command has not produced a message.
 *
 * Of a project command it sees the text that will run (scripts.ts). Results of tools stay out, so
 * that a poisoned file can't argue with it. Everything is clipped, visibly: a clipped diff still
 * shows what kind of change it is, and refusing long ones kept a 45 KB file from being written.
 */
import { within } from "../../fs/guard.ts"
import type { MessageWithParts } from "../../session/schema.ts"
import type { AskInput } from "../../tool/types.ts"
import type { ClassifierState } from "./classifier.ts"
import { shellView } from "../shell.ts"
import { projectScripts } from "./scripts.ts"
import { isSecretPath } from "./secrets.ts"

const KEEP_MESSAGES = 4
const KEEP_ANSWERS = 4
const MESSAGE_CHARS = 2_000
const REPLY_TO_CHARS = 1_500
const TASK_CHARS = 3_000
const VALUE_CHARS = 6_000
const DIFF_LINES = 300
const DIFF_CHARS = 16_000
const MAX_TARGETS = 20

/** Metadata that is a copy of something else, or UI bookkeeping */
const DROP = new Set(["preview", "segments", "job"])

export function describeOperation(input: AskInput, root: string): ClassifierState["operation"] {
  const details: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input.metadata ?? {})) {
    if (DROP.has(key) || value === undefined) continue
    details[key] = key === "diff" && typeof value === "string" ? clipDiff(value) : clipValue(value)
  }
  // What a project command really runs (scripts.ts). Kept out of clipValue's single
  // 6,000-character budget: each script is already capped on its own
  const command = input.metadata?.["command"]
  const workdir = input.metadata?.["workdir"]
  if (input.permission === "bash" && typeof command === "string") {
    const scripts = projectScripts(command, typeof workdir === "string" ? workdir : root, root)
    if (scripts.length > 0) details["projectScripts"] = scripts
    // `grep -r key .` doesn't say that it will print .env
    const secrets = shellView(input, root)?.secrets ?? []
    if (secrets.length > 0) details["readsSecretFiles"] = secrets.slice(0, MAX_TARGETS)
  }
  const file = input.metadata?.["filePath"]
  if (typeof file === "string") {
    details["insideWorkspace"] = within(file, root)
    // The classifier needs to know a key file is being written, not the key
    if (details["diff"] !== undefined && input.patterns.some((path) => isSecretPath(path, root))) details["diff"] = "(omitted: secret file)"
  }
  const targets = input.patterns.slice(0, MAX_TARGETS).map((target) => clip(target, 500))
  if (input.patterns.length > MAX_TARGETS) targets.push(`… ${input.patterns.length - MAX_TARGETS} more`)
  return { tool: input.permission, targets, details }
}

export function userVoice(history: MessageWithParts[]): ClassifierState["user"] {
  const messages: string[] = []
  const answers: string[] = []
  let agentSaid: string | undefined
  let replyingTo: string | undefined
  for (const { info, parts } of history) {
    const text = parts
      .flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : []))
      .join("\n")
      .trim()
    if (info.role === "user") {
      if (!text) continue
      messages.push(text)
      replyingTo = agentSaid
      agentSaid = undefined
      continue
    }
    if (text) agentSaid = text
    for (const part of parts) {
      // Only questions that got an answer: "nobody to ask" and dismissals are not the
      // user agreeing to anything
      if (part.type === "tool" && part.tool === "ask" && part.state.status === "completed" && part.state.metadata["answered"] === true) {
        answers.push(part.state.output)
      }
    }
  }
  return {
    messages: messages.slice(-KEEP_MESSAGES).map((message) => clip(message, MESSAGE_CHARS)),
    answers: answers.slice(-KEEP_ANSWERS).map((answer) => clip(answer, MESSAGE_CHARS)),
    // The tail: a question to the user sits at the end of what the agent wrote
    ...(replyingTo ? { replyingTo: tail(replyingTo, REPLY_TO_CHARS) } : {}),
  }
}

/**
 * A subagent's brief: the first message of its own session. What the program itself put in
 * front of it (repository state, notes about the session) isn't the job
 */
export function delegatedTask(history: MessageWithParts[]): string | undefined {
  for (const { info, parts } of history) {
    if (info.role !== "user") continue
    const text = parts.flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : [])).join("\n").trim()
    if (text) return clip(text, TASK_CHARS)
  }
  return undefined
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n… [${text.length - limit} more characters]`
}

function tail(text: string, limit: number): string {
  return text.length <= limit ? text : `[${text.length - limit} earlier characters] …\n${text.slice(-limit)}`
}

function clipValue(value: unknown): unknown {
  if (typeof value === "string") return clip(value, VALUE_CHARS)
  if (value === null || typeof value !== "object") return value
  const json = JSON.stringify(value)
  return json.length <= VALUE_CHARS ? value : clip(json, VALUE_CHARS)
}

function clipDiff(diff: string): string {
  const lines = diff.split("\n")
  const kept = lines.length > DIFF_LINES ? [...lines.slice(0, DIFF_LINES), `… [${lines.length - DIFF_LINES} more lines]`] : lines
  return clip(kept.join("\n"), DIFF_CHARS)
}
