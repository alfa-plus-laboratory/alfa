/**
 * Was this process started so that a closed terminal doesn't end it (`nohup alfa -p …`)?
 *
 * A closed window has to take the background jobs along, or a dev server lives on with its
 * port taken and nobody who knows it. But a handler for SIGHUP undoes nohup, which works by
 * ignoring the signal, and no API says so.
 *
 * ⚠ To be asked before a handler is set: that ends the ignoring.
 */
import { readFileSync } from "node:fs"

export function hangupIgnored(): boolean {
  try {
    if (process.platform === "linux") return firstBit(/^SigIgn:\s*([0-9a-f]+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1])
    if (process.platform === "darwin") return firstBit(Bun.spawnSync(["/bin/ps", "-o", "ignored=", "-p", String(process.pid)], { env: {} }).stdout.toString().trim())
  } catch { /* taken for an ordinary start */ }
  return false
}

/** SIGHUP is signal 1, the lowest bit of the mask */
function firstBit(mask: string | undefined): boolean {
  return mask !== undefined && /[13579bdf]$/i.test(mask)
}
