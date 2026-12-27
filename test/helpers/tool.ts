/** A throwaway workspace and a tool context in it, for tests that call a tool directly. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { AskInput, ToolContext } from "../../src/tool/types.ts"

export interface Workspace {
  root: string
  write(path: string, content: string | Uint8Array): string
  read(path: string): string
  ctx(over?: Partial<ToolContext>): ToolContext
  /** Every permission question so far */
  asked: AskInput[]
  dispose(): void
}

let calls = 0

export function workspace(name = "tool"): Workspace {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `alfa-${name}-`)))
  const asked: AskInput[] = []
  return {
    root,
    asked,
    write(path, content) {
      const target = join(root, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
      return target
    },
    read: (path) => readFileSync(join(root, path), "utf8"),
    ctx: (over = {}) => ({
      cwd: root, root, sessionID: root, messageID: "m", callID: `call${++calls}`,
      abortSignal: new AbortController().signal,
      ask: async (input) => { asked.push(input) },
      onProgress() {},
      metadata() {},
      ...over,
    }),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
}

export const failure = (promise: Promise<unknown>): Promise<string> =>
  promise.then(() => { throw new Error("it did not fail") }, (error: Error) => error.message)
