/**
 * What an attempt did, read from the session store it left behind.
 *
 * The output of a run mixes the answer with receipts, and an older version prints others.
 * The store holds every call with its input and result, in a shape that has only grown, so
 * two versions are measured the same way. Read as plain JSON and not with today's schema,
 * because the file may have been written by a version that had another one.
 */
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import type { Call, Outcome } from "./check.ts"

export interface Recorded extends Outcome {
  answer: string
  /** Messages the user typed */
  asked: number
  /** Nobody is at work: every agent has given its last answer */
  idle: boolean
}

interface Row { session_id: string; parent_id: string | null; info: string; part: string | null }

/** undefined = no session yet */
export function readSession(file: string): Recorded | undefined {
  if (!existsSync(file)) return undefined
  let rows: Row[]
  const db = new Database(file, { readonly: true })
  try {
    rows = db.query(`SELECT m.session_id, s.parent_id, m.data AS info, p.data AS part FROM message m
      JOIN session s ON s.id = m.session_id LEFT JOIN part p ON p.message_id = m.id
      ORDER BY s.time_created, m.time_created, m.id, p.time_created, p.id`).all() as Row[]
  } catch {
    // Its first write is still on the way
    return undefined
  } finally {
    db.close()
  }
  const main = rows.find((row) => row.parent_id === null)?.session_id
  if (main === undefined) return undefined

  const out: Recorded = { answer: "", calls: [], compactions: 0, asked: 0, idle: true }
  const last = new Map<string, { info: any; open: boolean }>()
  let message = "", answered = "", step = 0
  for (const row of rows) {
    const info = JSON.parse(row.info), part = row.part === null ? undefined : JSON.parse(row.part)
    const isNew = info.id !== message
    message = info.id
    const open = part?.type === "tool" && part.state.status !== "completed" && part.state.status !== "error"
    last.set(row.session_id, { info, open: open || (!isNew && last.get(row.session_id)?.open === true) })
    if (row.session_id !== main) continue
    if (isNew && info.role === "assistant") step++
    if (part?.type === "compact") out.compactions++
    if (part?.type === "text" && info.role === "user" && !part.synthetic) out.asked++
    if (part?.type === "text" && info.role === "assistant" && !part.synthetic && part.text.trim() !== "") {
      out.answer = answered === info.id ? `${out.answer}\n${part.text}` : part.text
      answered = info.id
    }
    if (part?.type === "tool") out.calls.push(callOf(part, step))
  }
  out.idle = [...last.values()].every(({ info, open }) => info.role === "assistant" && info.timeCompleted !== undefined && info.finish !== "tool-calls" && !open)
  return out
}

function callOf({ tool, state }: any, step: number): Call {
  const done = state.status === "completed"
  return { step, tool, input: state.input ?? {}, status: done ? "completed" : "error", output: String(done ? state.output : state.error ?? "") }
}

/** Calls that asked for the same thing as an earlier one */
export function repeated(calls: readonly Call[]): number {
  return calls.length - new Set(calls.map((call) => `${call.tool} ${JSON.stringify(call.input)}`)).size
}
