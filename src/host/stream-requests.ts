/**
 * What the session asks the host while it waits: may this run, which of these, call that tool
 * of yours. Request and answer, matched by id.
 *
 * ★ Nothing here gives up on its own while a person is asked: they may answer tomorrow. A
 *   question ends with an answer, with its turn, or with the host going away.
 */
import type { PromptRequest } from "../permission/gate.ts"
import type { Ruleset } from "../permission/rules.ts"
import type { Answer } from "../tool/types.ts"
import { plainLabel, wireToolName, type WireQuestion, type WireTool } from "./stream-tools.ts"
import type { Line } from "./stream-json.ts"

export type Json = Record<string, unknown>
export const asRecord = (value: unknown): Json => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {}

/** The host is gone, or never was one: nobody can answer in this run */
export class NobodyThereError extends Error {
  constructor() {
    super("Nobody can answer in this run.")
    this.name = "NobodyThereError"
  }
}

interface Open {
  resolve(value: Json): void
  reject(error: Error): void
}

export class HostRequests {
  private readonly open = new Map<string, Open>()
  private deaf = false

  constructor(private readonly send: (line: Line) => void) {}

  /** Rejects with the host's own error, on a timeout, when aborted, and when nobody is there */
  ask(request: Json, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Json> {
    if (this.deaf) return Promise.reject(new NobodyThereError())
    const id = crypto.randomUUID(), { signal, timeoutMs } = options
    return new Promise<Json>((resolve, reject) => {
      const settle = (then: () => void) => {
        if (!this.open.delete(id)) return
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        then()
      }
      const withdraw = (why: string) => settle(() => {
        this.send({ type: "control_cancel_request", request_id: id })
        reject(new Error(why))
      })
      const onAbort = () => withdraw("Cancelled")
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => withdraw(`No answer from the host within ${Math.round(timeoutMs / 1_000)} s`), timeoutMs)
      this.open.set(id, { resolve: (value) => settle(() => resolve(value)), reject: (error) => settle(() => reject(error)) })
      this.send({ type: "control_request", request_id: id, request })
      if (signal?.aborted) onAbort()
      else signal?.addEventListener("abort", onAbort, { once: true })
    })
  }

  /** @returns false for an answer to nothing: withdrawn meanwhile, or not ours */
  answer(response: Json): boolean {
    const one = this.open.get(String(response["request_id"] ?? ""))
    if (!one) return false
    if (response["subtype"] === "error") one.reject(new Error(String(response["error"] ?? "The host reported an error")))
    else one.resolve(asRecord(response["response"]))
    return true
  }

  /** Nobody will answer any more: end what is open, refuse what comes */
  hangUp(): void {
    this.deaf = true
    for (const one of [...this.open.values()]) one.reject(new NobodyThereError())
  }
}

// ─────────────────────────────────────────────── Permission

/** What is asked about, if the call itself isn't known: a request from outside any call */
export function callOf(request: PromptRequest): WireTool {
  const target = request.patterns[0] ?? ""
  if (request.permission === "path.read") return { name: "Read", input: { file_path: target } }
  if (request.permission === "path.write" || request.permission === "edit") return { name: "Edit", input: { file_path: target } }
  const command = request.metadata?.["command"]
  if (typeof command === "string" || request.permission === "bash") return { name: "Bash", input: { command: command ?? request.patterns.join("\n") } }
  return { name: wireToolName(request.permission), input: { target } }
}

const ruleContent = (pattern: string): string | undefined => pattern === "*" ? undefined : pattern.replace(/ \*$/, ":*")

/** The rules behind "always allow", in the host's notation. They come back if picked */
export function ruleSuggestion(request: PromptRequest, tool: string): Array<{ toolName: string; ruleContent?: string }> {
  return request.alwaysPatterns.map((pattern) => {
    const content = ruleContent(pattern)
    return { toolName: tool, ...(content === undefined ? {} : { ruleContent: content }) }
  })
}

export function permissionSuggestions(request: PromptRequest, tool: string): Json[] {
  if (request.permission.startsWith("path.")) {
    if (request.forbidAlways) return []
    return ["session", "localSettings"].map((destination) => ({ type: "addDirectories", directories: request.alwaysPatterns, destination }))
  }
  const out: Json[] = []
  if (request.permission === "edit" || request.permission === "exit_plan") out.push({ type: "setMode", mode: "acceptEdits", destination: "session" })
  const rules = ruleSuggestion(request, tool)
  if (rules.length === 0) return out
  // The shorter one first: the first button is the one tapped on a phone
  if (!request.forbidAlways || request.allowSession) out.push({ type: "addRules", rules, behavior: "allow", destination: "session" })
  if (!request.forbidAlways) out.push({ type: "addRules", rules, behavior: "allow", destination: "localSettings" })
  return out
}

/** One rule of a host in alfa's own table. Undefined = no rule we have a place for */
export function toRules(raw: unknown, action: Ruleset[number]["action"]): Ruleset {
  const permissions: Record<string, string> = { Bash: "bash", Read: "read", Edit: "edit", Write: "edit", WebFetch: "webfetch", WebSearch: "websearch", Agent: "task", Skill: "skill" }
  return (Array.isArray(raw) ? raw : []).flatMap((one) => {
    const { toolName, ruleContent: content } = asRecord(one)
    const permission = typeof toolName === "string" ? permissions[toolName] : undefined
    if (!permission) return []
    return [{ permission, pattern: typeof content === "string" ? content.replace(/:\*$/, " *") : "*", action }]
  })
}

// ─────────────────────────────────────────────── Questions

export function parseAnswers(questions: readonly WireQuestion[], response: Json): Map<string, Answer> {
  const input = asRecord(response["updatedInput"]), answers = asRecord(input["answers"]), notes = asRecord(input["annotations"])
  const out = new Map<string, Answer>()
  for (const { question, options, multiSelect } of questions) {
    const answer = answers[question]
    // Closed without a choice. The host may still send a sentence for models that know no better
    if (typeof answer !== "string" || answer.length === 0 || asRecord(notes[question])["unanswered"] !== undefined) {
      out.set(question, { kind: "cancelled" })
      continue
    }
    const labels = options.map((one) => one.label)
    const picked = multiSelect ? pickSeveral(answer, labels) : labels.includes(answer) || labels.some((one) => plainLabel(one) === answer) ? [plainLabel(answer)] : undefined
    out.set(question, picked ? { kind: "picked", choices: picked } : { kind: "typed", text: answer })
  }
  return out
}

/** Several choices arrive as one text, joined by commas; a label may have a comma of its own */
function pickSeveral(answer: string, labels: readonly string[]): string[] | undefined {
  const known = labels.toSorted((a, b) => b.length - a.length), picked: string[] = []
  let rest = answer.trim()
  while (rest.length > 0) {
    const label = known.find((one) => rest === one || rest.startsWith(`${one},`))
      ?? known.find((one) => rest === plainLabel(one) || rest.startsWith(`${plainLabel(one)},`))
    if (!label) return undefined
    picked.push(plainLabel(label))
    rest = rest.slice(rest.startsWith(label) ? label.length : plainLabel(label).length).replace(/^,\s*/, "")
  }
  return picked.length > 0 ? picked : undefined
}
