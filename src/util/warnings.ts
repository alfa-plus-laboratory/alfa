/**
 * Process warnings all go to the log file, never to the terminal.
 *
 * ── Why ──
 * The live area at the bottom (cli/live.ts) redraws by **erasing first**: it remembers
 * how many rows above the cursor its frame starts, goes up that many, clears down and
 * repaints. A write that bypasses it lands wherever the cursor is — inside the input box
 * — and pushes lines down, and the live area **doesn't know it happened**: the next
 * erase starts from the wrong row, so the warning and a torn half of the old frame stay
 * stuck in the scrollback for good. What the user sees is boxes broken off halfway, text
 * interleaved, and it piles up with every warning.
 *
 * It happened once in a real run: while agentflow was running, a
 * TimeoutOverflowWarning plus its stack got smeared across the middle of the screen,
 * and the whole lower frame went askew (that warning has since been fixed at the source,
 * see MAX_TIMEOUT_MS in tool/bash.ts — but the next warning will always come from
 * somewhere else, so this channel itself has to be plugged too).
 *
 * ── Two halves, and this file is only one of them ──
 * Bun prints warnings to fd 2 from native code, so patching `process.stderr.write`,
 * `console.error` or `process.emitWarning` doesn't catch them. Up to 1.3 a listener on the
 * `warning` event also stopped the printing; since 1.4 Bun does both.
 *
 *   - `--no-warnings` stops the printing and still delivers the event. It has to be there
 *     when the process starts: script/build.ts bakes it into the binary, and bin/alfa and
 *     the package.json scripts pass it when running from source.
 *   - The listener below keeps the content, in the log file.
 *
 * test/warnings.test.ts runs a child with exactly the arguments the binary gets, so a Bun
 * upgrade that changes either half turns red there.
 *
 * llm/stream.ts does the same for AI SDK warnings (reroutes them before they're emitted).
 * Together, those two are the **only two** places in this process that decide "where
 * warnings go".
 */
import { logger } from "./log.ts"

const log = logger("warn")

let installed = false

/**
 * Installing once is enough. Called first thing in main(), before the mode is even
 * known — the interactive live area gets torn apart, and on the `-p` path warnings
 * mixed into the output are equally meaningless, so no path wants them printed.
 */
export function captureWarnings(): void {
  if (installed) return
  installed = true
  process.on("warning", (warning: Error) => {
    log.warn(warning.name || "warning", { message: warning.message, stack: warning.stack })
  })
}
