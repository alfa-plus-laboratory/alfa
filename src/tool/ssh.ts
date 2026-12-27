/**
 * Existing SSH aliases go through the host broker; the tool reads no private keys and
 * splices no local shell command, and jump-host helpers in the local config fall within
 * the host's authorization.
 */
import { z } from "zod"
import type { ToolDef } from "./types.ts"
const DEFAULT_TIMEOUT = 30
const MAX_TIMEOUT = 120
const Parameters = z.object({
  host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/).describe("Alias or host name from the SSH configuration, without user@ or options"),
  action: z.enum(["inspect", "run"]),
  command: z.string().optional().describe("The remote command, for run"),
  timeout: z.number().min(0).optional().describe(`Seconds before it is stopped. Default ${DEFAULT_TIMEOUT}, at most ${MAX_TIMEOUT}.`),
})

/** In seconds like bash's. A number far above the limit can only be milliseconds */
export function sshTimeoutMs(value: number | undefined): number {
  if (value === undefined || !(value > 0)) return DEFAULT_TIMEOUT * 1000
  return Math.min(value >= 1000 ? value : value * 1000, MAX_TIMEOUT * 1000)
}

export const SshTool: ToolDef<z.infer<typeof Parameters>> = {
  id: "ssh", parameters: Parameters, outputSource: "command", keep: "end",
  description: `Runs a command on a remote host through the user's own SSH setup (aliases, jump hosts, keys).

- \`inspect\` shows how a host is configured and does not connect. To test the connection, \`run\` the command \`true\`.
- Commands run without a terminal. Keys are used but never shown to you.
- A failed connection does not show why: read the error before you name a cause.`,
  compact: {
    description: "Runs a command on a host from the user's SSH configuration with their keys. inspect shows the configuration without connecting; run executes command. The command true tests the connection.",
    parameters: z.object({
      host: z.string().describe("Alias or host name, without user@"),
      action: z.enum(["inspect", "run"]),
      command: z.string().optional(),
      timeout: z.number().optional().describe(`Seconds, at most ${MAX_TIMEOUT}`),
    }),
  },
  async execute(args, ctx) {
    if (!ctx.ssh) throw new Error("The ssh tool does not work in this run. Say so in your answer; do not go around it with bash.")
    const timeout = sshTimeoutMs(args.timeout)
    const result = await ctx.ssh({ ...args, timeout }, ctx.abortSignal, ctx.onProgress)
    const { displayOutput: body, exit } = result.metadata
    if (args.action !== "run" || typeof body !== "string") return result
    return {
      ...result,
      output: [
        ...(result.metadata.truncated ? ["(only the end of the output was kept)"] : []),
        body.trim() || "(no output)",
        // 255 is ssh's own code. Anything else is the remote command's, and no sign of a bad connection
        exit === 255 ? "[exit code 255: ssh itself failed, the reason is above]"
          : typeof exit === "number" ? `[exit code ${exit}]`
          : result.metadata["outcome"] === "timeout" ? `[Timed out after ${timeout / 1000} s and was stopped]`
          : `[${String(result.metadata["outcome"])}]`,
      ].join("\n"),
    }
  },
}
