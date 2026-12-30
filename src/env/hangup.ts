/**
 * Was this process started so that a closed terminal doesn't end it (`nohup alfa -p …`)?
 *
 * A closed window has to take the background jobs along, or a dev server lives on with its
 * port taken and nobody who knows it. But a handler for SIGHUP undoes nohup, which works by
 * ignoring the signal, and no API says so.
 *
 * ⚠ To be asked before a handler is set: that ends the ignoring.
 */
import { dlopen } from "bun:ffi"
import { readFileSync } from "node:fs"

const SIGHUP = 1
/** SIG_IGN, the address that stands for "ignore it" */
const IGNORE = 1n

export function hangupIgnored(): boolean {
  try {
    // The lowest bit of the mask is signal 1
    if (process.platform === "linux") return /^SigIgn:\s*[0-9a-f]*[13579bdf]$/m.test(readFileSync("/proc/self/status", "utf8"))
    if (process.platform === "darwin") return handlerOnMac() === IGNORE
  } catch { /* taken for an ordinary start */ }
  return false
}

/** ⚠ Not from ps: on macOS it has no column for ignored signals. A child doesn't show it either, Bun resets them for it */
function handlerOnMac(): bigint | undefined {
  const system = dlopen("/usr/lib/libSystem.B.dylib", { sigaction: { args: ["i32", "ptr", "ptr"], returns: "i32" } })
  try {
    // struct sigaction begins with the handler, 8 of its 16 bytes
    const now = new BigUint64Array(4)
    return system.symbols.sigaction(SIGHUP, null, now) === 0 ? now[0] : undefined
  } finally { system.close() }
}
