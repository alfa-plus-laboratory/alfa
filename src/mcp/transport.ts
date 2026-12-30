/**
 * The **pipe** to one MCP server: messages in and out, one JSON text each.
 *
 * Two kinds: a child process with one message per line (here), and an address that takes
 * each message as an HTTP request of its own (http.ts). protocol.ts and client.ts don't
 * know which one they talk through.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { startable } from "../env/installed.ts"
import { buildChildEnv } from "../env/whitelist.ts"
import { killGroup } from "../tool/bash/kill.ts"
import { logger } from "../util/log.ts"
import type { McpServerEntry } from "./config.ts"
import { httpTransport } from "./http.ts"
import { MAX_MESSAGE_CHARS, type SendOptions } from "./protocol.ts"

const log = logger("mcp")

export interface Transport {
  /** Send one message (without the newline; the implementation adds it) */
  send(line: string, options?: SendOptions): void
  /** Received one complete message */
  onMessage(handler: (line: string) => void): void
  /**
   * The pipe broke. The argument is a reason that can be told to a human.
   *
   * ★ **Several** can be attached, and not one may be dropped. This path has at least two
   *   listeners: JsonRpcClient has to reject every pending request, and McpClient has to
   *   record "why it broke" for the UI. Writing it as "keep only the last one" doesn't
   *   just cost one notification — those Promises never settle, and whoever awaits them
   *   waits forever (in tests, the whole test process hangs and never exits).
   */
  onClose(handler: (why: string) => void): void
  /** Close it. Must be safe to call again when already closed */
  close(): Promise<void>
  /** What the server printed last, for the user to see why it doesn't work. Never for the model */
  lastWords?(): string | undefined
}

export function openTransport(entry: McpServerEntry, root: string): Transport {
  return entry.url === undefined ? stdioTransport(entry, root) : httpTransport(entry)
}

/**
 * stdio transport: start a child process and use its stdin/stdout as the pipe.
 *
 * ── Three things that must be done right ──
 *
 * ① **Not one character of the server's stderr may reach the terminal.** Nearly all of
 *    them print startup logs to stderr, and one line written behind the live area's back
 *    tears the frame apart and leaves the debris in the scrollback (see cli/live.ts; the
 *    same hole, with the process's own warnings as the source, is plugged in
 *    util/warnings.ts). So stderr is piped, never inherited, and goes to the log file in
 *    its entirety.
 *
 * ② **It must be possible to kill it along with its descendants.** MCP servers are often
 *    `npx …`, and the thing doing the real work is the grandchild; killing only the direct
 *    child leaves behind an unsupervised resident process — one that outlives alfa (the
 *    orphaned process once burned over four hundred CPU hours; that's the lesson).
 *    So on POSIX it starts its own process group, and closing goes through bash's
 *    already-proven killGroup: there should be only one implementation of how to kill a
 *    process tree cleanly.
 *
 * ③ **One line is one message, and one line may arrive in several pieces.** stdout is a
 *    byte stream with no notion of "messages": one JSON may be cut into three chunks, or
 *    three may be squeezed into one chunk. So this buffers on its own and splits on \n.
 */
export function stdioTransport(entry: McpServerEntry, root: string): Transport {
  const command = entry.command ?? "", ownPath = Object.entries(entry.env ?? {}).find(([name]) => name.toUpperCase() === "PATH")?.[1]
  const proc: ChildProcess = spawn(startable(command, root, ownPath), entry.args ?? [], {
    cwd: entry.cwd ?? root,
    // ★ Goes through the gatekeeper, not `{...process.env}`.
    //
    //   The typical MCP server is `npx some-mcp-server` — code someone else wrote, just
    //   downloaded onto this machine. Passing the whole environment through means
    //   handing it ANTHROPIC_API_KEY, ALFA_KEY_*, AWS_* and GITHUB_TOKEN all together,
    //   none of which it needs.
    //   The header of env/whitelist.ts cites exactly this scenario as its reason to
    //   exist, and this was once the only spawn in the whole repo that bypassed it.
    //
    //   entry.env comes after, so what's written explicitly in config (including
    //   `${VAR}` expansion) still takes effect — that is the proper way to "give this
    //   server the one token it needs".
    //
    //   On Windows the name of a program without a folder is looked for in the current folder
    //   first, by npx.cmd too when it starts node. The variable is Windows' own way to say no.
    env: { ...buildChildEnv().env, ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}), ...entry.env },
    stdio: ["pipe", "pipe", "pipe"],
    // On Windows detached means something else (open a new console window); there the
    // tree is reaped with taskkill /T
    detached: process.platform !== "win32",
    windowsHide: true,
  })

  const messageHandlers: Array<(line: string) => void> = []
  const closeHandlers: Array<(why: string) => void> = []
  let closed: string | undefined
  /**
   * Already set about killing it. Separate from closed: after the process dies on its own,
   * close() still has to clean up after it
   */
  let killed = false
  /** The pieces of a line that hasn't ended. Joined once it does: a long one comes in hundreds */
  let pieces: string[] = []
  let held = 0
  let words = ""
  /** What came on stdout and isn't a message. Many a server that "doesn't answer" prints its log there */
  let stray = ""

  const finish = (why: string): void => {
    if (closed) return
    closed = why
    for (const handler of closeHandlers) handler(why)
  }

  proc.stdout?.setEncoding("utf8")
  proc.stdout?.on("data", (chunk: string) => {
    if (closed) return
    pieces.push(chunk)
    held += chunk.length
    if (held > MAX_MESSAGE_CHARS) {
      pieces = []
      finish("the server sent a message without an end")
      void killGroup(proc)
      return
    }
    if (!chunk.includes("\n")) return
    const lines = pieces.join("").split("\n")
    pieces = [lines.pop()!]
    held = pieces[0]!.length
    for (const raw of lines) {
      const line = raw.trim()
      if (line.length === 0) continue
      if (stray === "" && !line.startsWith("{") && !line.startsWith("[")) stray = line.slice(0, 200)
      for (const handler of messageHandlers) handler(line)
    }
  })
  // A server that closed its stdin, or died with a message on the way to it. Unhandled, this
  // error would end alfa
  proc.stdin?.on("error", (error: Error) => finish(`the server stopped reading — ${error.message}`))

  proc.stderr?.setEncoding("utf8")
  proc.stderr?.on("data", (chunk: string) => {
    // To the log, not the screen. When something breaks, "what the server said on stderr
    // at the time" is first-hand evidence (the log is only written with ALFA_DEBUG=1)
    log.warn(`${entry.name} stderr`, { text: chunk.trimEnd().slice(-2000) })
    words = (words + chunk).slice(-2000)
  })

  // spawn itself failed (a nonexistent command is the most common kind). This must say
  // which server and which command — that config line is exactly what the user has to
  // go fix next
  proc.on("error", (error: Error) => finish(`could not start "${command}" — ${error.message}`))
  proc.on("close", (code, signal) => {
    const how = signal ? `killed by ${signal}` : `exited with code ${code ?? "null"}`
    finish(`the server process ${how}`)
  })

  return {
    send(line: string): void {
      if (closed) throw new Error(`mcp server "${entry.name}" is not running`)
      proc.stdin?.write(line + "\n")
    },
    onMessage(handler) {
      messageHandlers.push(handler)
    },
    onClose(handler) {
      closeHandlers.push(handler)
      // Already dead before the handler was attached: fire it once now — otherwise the
      // caller waits for a notification that never comes
      if (closed) handler(closed)
    },
    lastWords: () => words.trim().split("\n").at(-1)?.trim() || stray || undefined,
    async close(): Promise<void> {
      // ★ Closing it ourselves must go through finish too. The requests waiting on the
      //   other side can't tell "it died on its own" from "we closed it" — either way
      //   they'll get no answer, and without a notification they hang forever. A process
      //   that hangs on wrap-up is costlier to track down than any kind of error.
      const first = !killed
      killed = true
      finish("the connection to the server was closed")
      if (!first) return
      try {
        proc.stdin?.end()
      } catch {
        // Already broken — never mind; it still gets killed below
      }
      await killGroup(proc)
    },
  }
}
