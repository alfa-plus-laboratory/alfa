/** The user's rules about sites, against a real server on this machine: a redirect is another site. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { PermissionGate, type PromptRequest } from "../src/permission/gate.ts"
import type { PermissionRules } from "../src/permission/user-rules.ts"
import { createToolContext } from "../src/tool/context.ts"
import { WebFetchTool } from "../src/tool/webfetch.ts"

let server: ReturnType<typeof Bun.serve>, seen: string[] = []
/** The same server under two names, which are two sites */
const at = (host: string, path: string) => `http://${host}:${server.port}${path}`
beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
    const { pathname, host } = new URL(request.url)
    seen.push(`${host.split(":")[0]}${pathname}`)
    const to = pathname.startsWith("/to/") ? at("localhost", pathname.slice(3)) : pathname.startsWith("/twice/") ? at("127.0.0.1", `/to${pathname.slice(6)}`) : undefined
    return to ? Response.redirect(to) : new Response(`<p>PAGE ${pathname}</p>`, { headers: { "content-type": "text/html" } })
  } })
})
afterAll(() => { void server.stop(true) })

async function fetched(rules: PermissionRules, url: string, answer: "once" | "reject" = "once") {
  const asked: PromptRequest[] = [], gate = new PermissionGate(async (request) => { asked.push(request); return answer }, { root: "/w", rules: [rules], auto: async () => ({ allow: true }) })
  gate.setMode("bypass")
  const ctx = createToolContext({ cwd: "/w", root: "/w", sessionID: "s", ask: (input) => gate.ask(input), askRules: (input) => gate.askRules(input), onProgress() {}, onMetadata() {} }, { messageID: "m", callID: "c", abortSignal: new AbortController().signal })
  seen = []
  const text = await WebFetchTool.execute({ url }, ctx).then(({ output }) => output, (error: Error) => error.message)
  return { text, asked: asked.map(({ patterns }) => patterns[0]), seen }
}

test("★ a denied site is not reached through a redirect, however many there are, nor from the cache", async () => {
  const deny = { deny: ["WebFetch(domain:localhost)"] }
  for (const path of ["/to/a", "/twice/a"]) {
    const { text, seen } = await fetched(deny, at("127.0.0.1", path))
    expect(text).toContain("WebFetch(domain:localhost)")
    expect(seen.filter((each) => each.startsWith("localhost"))).toEqual([])
  }
  // Fetched when it was allowed, and now it is in the cache under the first address
  expect((await fetched({}, at("127.0.0.1", "/to/cached"))).text).toContain("PAGE /cached")
  const later = await fetched(deny, at("127.0.0.1", "/to/cached"))
  expect([later.text.includes("PAGE"), later.text.includes("is set to deny"), later.seen]).toEqual([false, true, []])
  expect((await fetched(deny, at("127.0.0.1", "/fine"))).text).toContain("PAGE /fine")
})

test("★ an ask is asked about for the place it leads to, and a no is one", async () => {
  const ask = { ask: ["WebFetch(domain:localhost)"] }, yes = await fetched(ask, at("127.0.0.1", "/to/asked"))
  expect([yes.asked, yes.text.includes("PAGE /asked")]).toEqual([[at("localhost", "/asked")], true])
  const no = await fetched(ask, at("127.0.0.1", "/to/refused"), "reject")
  expect([no.asked.length, no.text.includes("PAGE"), no.seen]).toEqual([1, false, ["127.0.0.1/to/refused"]])
})

test("a name with a dot at the end is the same name", async () => {
  expect((await fetched({ deny: ["WebFetch(domain:localhost)"] }, at("localhost.", "/dot"))).text).toContain("is set to deny")
})
