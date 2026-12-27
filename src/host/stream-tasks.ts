/**
 * Work that outlives the call that started it: subagents, and commands in the background.
 *
 * ★ The full list goes out on every change. A host ends sessions nobody looks at, and this
 *   list is what tells it that one of them is still working.
 *
 * Jobs are followed by comparing snapshots, not by events: the job tables are the only
 * place that knows about every start and end, and a job may start, end and be woken again
 * by a message.
 */
import { appendFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { join } from "node:path"
import type { UIEvent } from "../agent/events.ts"
import { ensureDirSync } from "../fs/dir.ts"
import type { ToolPart } from "../session/schema.ts"
import type { JobSnapshot } from "../tool/background.ts"
import { redact } from "../util/redact.ts"
import { dataDir, toolOutputDir } from "../util/xdg.ts"
import { agentTaskID, commandTaskID, toolUseID, type Line } from "./stream-json.ts"
import { innerCall, wireToolName } from "./stream-tools.ts"

const PROGRESS_EVERY_MS = 1_000
const POLL_MS = 1_000
/** A subagent alfa sent out on its own belongs to no call; everything else is found at once */
const UNCLAIMED_AFTER_MS = 2_000
/** Shorter than this, a "background" command was over before its call came back */
const SETTLED_MS = 600
/** A server that logs for days must not fill the disk */
const MAX_OUTPUT_BYTES = 50_000_000
const OUTPUT_KEPT_MS = 7 * 24 * 60 * 60_000
const OUTPUT_DIR = "tasks-"

export interface TaskSource {
  agents(): readonly JobSnapshot[]
  commands(): readonly JobSnapshot[]
  /** What a command has printed since the last time this was asked */
  output(id: string): Promise<string>
}

interface Task {
  id: string
  kind: "local_agent" | "local_bash"
  job: string
  /** The call that started it, which its lines belong to for good */
  call?: string
  /** The call that started this run of it: the same, or the message that woke it */
  runCall?: string
  description: string
  startedAt: number
  seenAt: number
  announced: boolean
  over: boolean
  file?: string
  written: number
  toolUses: number
  tokens: number
  lastTool?: string
  progressAt: number
  /** Events of a subagent whose call isn't known yet */
  early: UIEvent[]
}

/** Where the output of the command that this call started is written */
export function outputFile(part: Pick<ToolPart, "id" | "sessionID">): string {
  const dir = `${OUTPUT_DIR}${createHash("sha256").update(part.sessionID).digest("hex").slice(0, 16)}`
  return join(dataDir(), "tool-output", dir, `${commandTaskID(part.id)}.output`)
}

export class Tasks {
  private readonly tasks = new Map<string, Task>()
  /** Calls that may start a job and haven't come back yet, with the subagent that made them */
  private calls: Array<{ part: ToolPart; owner?: string }> = []
  private listed = ""
  private timer: ReturnType<typeof setInterval> | undefined
  /** One copy at a time per command, or two pieces could change places */
  private readonly copies = new Map<string, Promise<void>>()

  constructor(private readonly source: TaskSource, private readonly send: (line: Line) => void, private readonly inner: (task: { id: string; call: string; job: string }, event: UIEvent) => void) {}

  taskID(job: string): string | undefined {
    return this.tasks.get(job)?.id
  }

  outputFile(job: string): string | undefined {
    return this.tasks.get(job)?.file
  }

  byID(id: string): { job: string; kind: Task["kind"]; over: boolean } | undefined {
    return [...this.tasks.values()].find((task) => task.id === id)
  }

  /** A call of the main conversation, or of a subagent */
  call(part: ToolPart, owner?: string): void {
    const { tool, input } = "input" in part.state ? innerCall(part.tool, part.state.input) : { tool: part.tool, input: {} }
    if (tool !== "task" && tool !== "message" && tool !== "bash") return
    const at = this.calls.findIndex((one) => one.part.id === part.id)
    if (part.state.status === "running" && at < 0) this.calls.push({ part, ...(owner ? { owner } : {}) })
    if (part.state.status === "completed" || part.state.status === "error") {
      // By now the call itself says which job it started
      const job = part.state.metadata["job"]
      if (typeof job === "string" && tool !== "message") {
        this.sync()
        const task = this.tasks.get(job)
        if (task && task.call === undefined && (tool === "task" || input["background"] === true || part.state.metadata["background"] === true)) this.claim(task, part)
      }
      if (at >= 0) this.calls.splice(at, 1)
    }
    this.sync()
  }

  agentEvent(job: string, event: UIEvent): void {
    if (event.type === "tool.state") this.call(event.part, job)
    else this.sync()
    const task = this.tasks.get(job)
    if (!task) return
    if (task.call === undefined) task.early.push(event)
    else this.inner({ id: task.id, call: task.call, job }, event)
    if (event.type === "step.finish") {
      const { tokens } = event.part
      task.tokens = tokens.total ?? tokens.input + tokens.output
    }
    if (event.type !== "tool.state" || event.part.state.status !== "running") return
    task.toolUses++
    task.lastTool = wireToolName(innerCall(event.part.tool, event.part.state.input).tool)
    this.progress(task)
  }

  /** Compare what runs now with what was sent last */
  sync(): void {
    const agents = this.source.agents(), commands = this.source.commands()
    for (const job of agents) this.follow(job, "local_agent")
    for (const job of commands) this.follow(job, "local_bash")
    // Queued ones as well: they are work the session still has to do
    const active = [...agents, ...commands].filter((job) => job.status !== "exited" && this.tasks.has(job.id))
    const tasks = active.map((job) => {
      const task = this.tasks.get(job.id)!, parent = job.owner === undefined ? undefined : this.tasks.get(job.owner)?.id
      return { task_id: task.id, task_type: task.kind, description: task.description, ...(parent ? { parent_task_id: parent } : {}) }
    })
    const key = tasks.map((task) => task.task_id).join()
    if (key !== this.listed) {
      this.listed = key
      this.send({ type: "system", subtype: "background_tasks_changed", tasks })
    }
    if (active.length > 0 && !this.timer) {
      this.timer = setInterval(() => this.sync(), POLL_MS)
      this.timer.unref?.()
    } else if (active.length === 0 && this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /** Nothing is written after this; output that is already there still gets to its file */
  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await Promise.all([...this.tasks.values()].filter((task) => task.file).map((task) => this.mirror(task)))
  }

  private follow(job: JobSnapshot, kind: Task["kind"]): void {
    let task = this.tasks.get(job.id)
    if (!task) {
      if (kind === "local_bash" && job.status === "exited" && (job.endedAt ?? 0) - job.startedAt < SETTLED_MS) return
      task = {
        id: kind === "local_agent" ? agentTaskID(job.sessionID ?? job.id) : commandTaskID(`${job.id}:${job.startedAt}`),
        kind, job: job.id, description: job.command, startedAt: job.startedAt, seenAt: Date.now(),
        announced: false, over: false, written: 0, toolUses: 0, tokens: 0, progressAt: 0, early: [],
      }
      this.tasks.set(job.id, task)
    }
    if (task.over && job.status !== "exited") {
      // Woken by a message: the same task, and its lines still belong to the first call
      Object.assign(task, { over: false, announced: false, description: job.command, toolUses: 0, progressAt: 0, runCall: undefined, seenAt: Date.now() })
    }
    if (job.status === "queued") return
    if (!task.announced) {
      if (task.runCall === undefined) this.find(task, job)
      // A job starts before its call has been heard of
      if (task.runCall === undefined && Date.now() - task.seenAt < UNCLAIMED_AFTER_MS && job.status !== "exited") return
      this.announce(task, job)
    }
    if (task.file && !task.over) void this.mirror(task)
    if (job.status === "exited" && !task.over) this.finish(task, job)
  }

  /** The call that is waiting for exactly this job */
  private find(task: Task, job: JobSnapshot): void {
    if (task.call !== undefined) {
      // Hosts tell one run of an agent from the next by the call behind it
      const wake = this.calls.find(({ part }) => {
        const { tool, input } = innerCall(part.tool, "input" in part.state ? part.state.input : {})
        return tool === "message" && (input["to"] === job.id || input["to"] === job.sessionID)
      })
      if (wake) task.runCall = toolUseID(wake.part.id)
      return
    }
    const found = this.calls.find(({ part, owner }) => {
      if (owner !== job.owner || !("input" in part.state)) return false
      const { tool, input } = innerCall(part.tool, part.state.input), id = toolUseID(part.id)
      if ([...this.tasks.values()].some((other) => other.call === id)) return false
      if (task.kind === "local_bash") return tool === "bash" && input["background"] === true && input["command"] === job.command
      return tool === "task" && typeof input["prompt"] === "string" && input["prompt"].trim().startsWith(job.command)
    })
    if (found) this.claim(task, found.part)
  }

  private claim(task: Task, part: ToolPart): void {
    task.call = task.runCall = toolUseID(part.id)
    if (task.kind === "local_bash") {
      task.id = commandTaskID(part.id)
      task.file = outputFile(part)
      try {
        ensureDirSync(join(task.file, ".."), { mode: 0o700 })
        writeFileSync(task.file, "", { mode: 0o600 })
      } catch {
        delete task.file
      }
    }
    for (const event of task.early.splice(0)) this.inner({ id: task.id, call: task.call, job: task.job }, event)
  }

  private announce(task: Task, job: JobSnapshot): void {
    task.announced = true
    task.startedAt = job.startedAt
    const part = this.calls.find((one) => toolUseID(one.part.id) === task.call)?.part
    const input = part && "input" in part.state ? innerCall(part.tool, part.state.input).input : {}
    this.send({
      ...this.line("task_started", task, job), task_type: task.kind, is_backgrounded: true, written_at: new Date(job.startedAt).toISOString(),
      ...(task.kind === "local_agent" ? { subagent_type: "general", ...(typeof input["prompt"] === "string" ? { prompt: input["prompt"] } : {}) } : {}),
    })
  }

  private progress(task: Task): void {
    if (!task.announced || task.over || Date.now() - task.progressAt < PROGRESS_EVERY_MS) return
    task.progressAt = Date.now()
    this.send({ ...this.line("task_progress", task), usage: this.usage(task, Date.now()), ...(task.lastTool ? { last_tool_name: task.lastTool } : {}) })
  }

  private finish(task: Task, job: JobSnapshot): void {
    task.over = true
    const status = job.signal !== undefined || job.exit === null ? "stopped" : job.exit === 0 ? "completed" : "failed"
    const how = status === "completed" ? "completed (exit code 0)" : status === "stopped" ? "was stopped" : `failed with exit code ${job.exit ?? "?"}`
    const end = job.endedAt ?? Date.now(), usage = this.usage(task, end)
    const line: Line = {
      ...this.line("task_notification", task, job), task_type: task.kind, status, duration_ms: usage.duration_ms, written_at: new Date(end).toISOString(),
      summary: task.kind === "local_agent" ? task.description : `Background command "${task.description}" ${how}`,
      ...(task.kind === "local_agent" ? { usage } : {}), ...(task.file ? { output_file: task.file } : {}),
    }
    if (task.file) void this.mirror(task).finally(() => this.send(line))
    else this.send(line)
  }

  private usage(task: Task, now: number): { total_tokens: number; tool_uses: number; duration_ms: number } {
    return { total_tokens: task.tokens, tool_uses: task.toolUses, duration_ms: Math.max(0, now - task.startedAt) }
  }

  private line(subtype: string, task: Task, job?: JobSnapshot): Line {
    const parent = job?.owner === undefined ? undefined : this.tasks.get(job.owner)?.id
    return {
      type: "system", subtype, task_id: task.id, ...(task.runCall ?? task.call ? { tool_use_id: task.runCall ?? task.call } : {}), description: task.description,
      ...(parent ? { parent_task_id: parent } : {}),
    }
  }

  /** Copy what a command printed since the last time */
  private mirror(task: Task): Promise<void> {
    const copy = (this.copies.get(task.job) ?? Promise.resolve()).then(async () => {
      if (!task.file || task.written > MAX_OUTPUT_BYTES) return
      const text = redact(await this.source.output(task.job))
      if (text.length === 0) return
      appendFileSync(task.file, text)
      task.written += Buffer.byteLength(text)
      if (task.written > MAX_OUTPUT_BYTES) appendFileSync(task.file, "\n[… the rest is not written to this file]\n")
    }).catch(() => { /* the command goes on; only the copy is missing */ })
    this.copies.set(task.job, copy)
    return copy
  }
}

/** Output files of sessions that ended long ago */
export function sweepTaskOutput(now = Date.now()): void {
  try {
    const root = toolOutputDir()
    for (const name of readdirSync(root)) {
      const path = join(root, name)
      if (name.startsWith(OUTPUT_DIR) && statSync(path).mtimeMs < now - OUTPUT_KEPT_MS) rmSync(path, { recursive: true, force: true })
    }
  } catch {
    // Next time
  }
}
