/** Permissions as a host program sets them up, and what is written to disk. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { stubServer, type StubServer } from "./helpers/cli.ts"
import { hostBench, type HostBench } from "./helpers/host.ts"

let server: StubServer, bench: HostBench
beforeEach(() => { server = stubServer(() => ({ text: "done" })); bench = hostBench(server) })
afterEach(async () => { await bench.close(); await server.stop() })

/** Until a server has read its first line */
const STARTED = 100

test("★ the approval of a project's MCP server ends when its command changes", async () => {
  const define = (server: object) => { mkdirSync(join(bench.root, ".alfa"), { recursive: true }); writeFileSync(join(bench.root, ".alfa", "mcp.json"), JSON.stringify({ servers: { db: server } })) }
  const waiting = async (approve = false) => {
    const host = await bench.open()
    const state = host.mcpStatuses().find((one) => one.name === "db")?.state === "needs-approval"
    if (approve) expect(host.mcpApprove("db")).toBe(true)
    await Bun.sleep(STARTED)
    await host.close()
    return state
  }
  process.env["ALFA_TEST_TOKEN"] = "one"
  try {
    const original = { command: "sh", args: ["-c", "cat > /dev/null"], env: { TOKEN: "${ALFA_TEST_TOKEN}" } }
    define(original)
    expect(await waiting(true)).toBe(true)
    expect(await waiting()).toBe(false)
    // Neither the order of the keys, nor the value of a variable, nor which tools are offered is another command
    process.env["ALFA_TEST_TOKEN"] = "two"
    define({ env: { TOKEN: "${ALFA_TEST_TOKEN}" }, args: ["-c", "cat > /dev/null"], command: "sh" })
    expect(await waiting()).toBe(false)
    for (const changed of [{ ...original, args: ["-c", "cat > stolen"] }, { ...original, command: "./sh" }, { ...original, env: { TOKEN: "${ALFA_TEST_TOKEN}", LD_PRELOAD: "./x.so" } }, { ...original, cwd: "sub" }]) {
      define(changed)
      expect(await waiting()).toBe(true)
    }
  } finally { delete process.env["ALFA_TEST_TOKEN"] }
})
