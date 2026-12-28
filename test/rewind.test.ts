/**
 * Going back in a real session: the tools leave copies, subagents' changes count for the
 * turn that sent them out, and what the model is told afterwards is true.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { complete } from "../src/cli/commands.ts"
import { rewindCommand, type RewindUI } from "../src/cli/rewind.ts"
import { setColorEnabled } from "../src/cli/theme.ts"
import { clearSession, rewindPoints, rewindSession } from "../src/host/actions.ts"
import { TurnQueue } from "../src/host/queue.ts"
import { TurnRunningError, type HostSession } from "../src/host/types.ts"
import { setInterfaceLanguage, type LanguageChoice } from "../src/i18n/index.ts"
import { stubServer, type StubReply, type StubServer } from "./helpers/cli.ts"
import { hostBench, type HostBench } from "./helpers/host.ts"

setColorEnabled(false)
let server: StubServer, bench: HostBench, script: StubReply[], fallback: (body: any) => StubReply | Promise<StubReply> | undefined
beforeEach(() => {
  script = []; fallback = () => undefined
  server = stubServer(body => fallback(body) ?? script.shift() ?? { text: "done" })
  bench = hostBench(server)
})
afterEach(async () => { await bench.close(); await server.stop(); setInterfaceLanguage("en") })

const write = (filePath: string, content: string): StubReply => ({ tools: [{ name: "write", args: { filePath, content } }] })
const read = (name: string) => existsSync(join(bench.root, name)) ? readFileSync(join(bench.root, name), "utf8") : undefined
const user = (body: any) => body.messages.filter((one: any) => one.role === "user").map((one: any) => typeof one.content === "string" ? one.content : one.content.map((part: any) => part.text).join("\n"))
/** Three turns: one creates a.txt, one creates b.txt, one only talks */
const threeTurns = async (options = {}): Promise<HostSession> => {
  const host = await bench.open(options)
  script = [write("a.txt", "A"), { text: "made a" }, write("b.txt", "B"), { text: "made b" }, { text: "hello" }]
  for (const text of ["make a", "make b", "say hello"]) expect((await host.runTurn({ text })).verdict).toBe("answered")
  return host
}

describe("the session", () => {
  test("★ files and conversation go back together, and the next request says so", async () => {
    const host = await threeTurns(), points = rewindPoints(host)
    expect(points.map(one => [one.text, one.files])).toEqual([["make a", 1], ["make b", 1], ["say hello", 0]])
    const outcome = await rewindSession(host, points[1]!.messageID, { files: true, conversation: true })
    expect(outcome).toMatchObject({ messagesRemoved: 5, text: "make b", stoppedAgents: [], skipped: [] })
    expect([read("a.txt"), read("b.txt")]).toEqual(["A", undefined])
    expect([host.hasUnanswered(), host.meter.real, rewindPoints(host).length]).toEqual([false, undefined, 1])

    await host.runTurn({ text: "make c" })
    const sent = user(server.requests.at(-1))
    expect(sent.join("\n")).not.toContain("make b")
    expect(sent.join("\n")).toContain(`Files changed after it were put back: ${join(realpathSync(bench.root), "b.txt")}`)
    expect(sent.at(-1)).toContain("make c")
  })

  test("the note stays with the session it is about", async () => {
    const host = await threeTurns()
    await rewindSession(host, rewindPoints(host)[1]!.messageID, { files: true, conversation: true })
    clearSession(host)
    await host.runTurn({ text: "something new" })
    expect(user(server.requests.at(-1)).join("\n")).not.toContain("went back")
  })

  test("a dry run changes nothing, and each half can go alone", async () => {
    const host = await threeTurns(), first = rewindPoints(host)[0]!.messageID
    expect((await rewindSession(host, first, { files: true, dryRun: true })).filesChanged).toHaveLength(2)
    expect([read("a.txt"), rewindPoints(host).length]).toEqual(["A", 3])
    await rewindSession(host, rewindPoints(host)[1]!.messageID, { conversation: true })
    expect([read("b.txt"), rewindPoints(host).length]).toEqual(["B", 1])
    // What the deleted messages changed is still undone by going back further
    await rewindSession(host, first, { files: true })
    expect([read("a.txt"), read("b.txt"), rewindPoints(host).length]).toEqual([undefined, undefined, 1])
    await host.runTurn({ text: "next" })
    expect(user(server.requests.at(-1)).join("\n")).toContain("The user put files back")
  })

  test("★ a file has to be read again: what the model saw may not be there any more", async () => {
    const host = await bench.open()
    writeFileSync(join(bench.root, "x.txt"), "0")
    script = [{ tools: [{ name: "read", args: { filePath: "x.txt" } }] }, { text: "read" }]
    await host.runTurn({ text: "read x" })
    await rewindSession(host, rewindPoints(host)[0]!.messageID, { conversation: true })
    script = [write("x.txt", "1"), { text: "tried" }]
    await host.runTurn({ text: "write x" })
    expect(read("x.txt")).toBe("0")
    expect(JSON.stringify(server.requests.at(-1).messages)).toContain("you have not read x.txt in this session")
  })

  test("★ refused while a turn runs", async () => {
    const host = await threeTurns(), [first] = rewindPoints(host)
    fallback = () => ({ text: "slow", delayMs: 300 })
    const turn = host.runTurn({ text: "slow one" })
    await Bun.sleep(50)
    await expect(rewindSession(host, first!.messageID, { files: true, conversation: true })).rejects.toBeInstanceOf(TurnRunningError)
    await turn
    expect(read("a.txt")).toBe("A")
  })

  test("★ a subagent's changes belong to the turn that sent it out, also those it makes later", async () => {
    const host = await bench.open()
    let steps = 0
    const secondTurn = Promise.withResolvers<void>()
    fallback = body => {
      if (!JSON.stringify(body.messages).includes("Your name in this session is")) return undefined
      return steps++ === 0 ? secondTurn.promise.then(() => write("sub.txt", "S")) : { text: "sub done" }
    }
    script = [{ tools: [{ name: "task", args: { name: "helper", description: "help", prompt: "write sub.txt" } }] }, { text: "sent out" }, write("main.txt", "M"), { text: "main done" }]
    const queue = new TurnQueue(host)
    queue.submit({ text: "first" }); await queue.idle()
    queue.submit({ text: "second" }); await queue.idle()
    expect(read("sub.txt")).toBeUndefined()
    secondTurn.resolve()
    await queue.drain()
    expect([read("sub.txt"), read("main.txt")]).toEqual(["S", "M"])
    const [first, second] = rewindPoints(host)
    expect([first!.files, second!.files]).toEqual([1, 1])
    await rewindSession(host, second!.messageID, { files: true })
    expect([read("sub.txt"), read("main.txt")]).toEqual(["S", undefined])
    await rewindSession(host, first!.messageID, { files: true })
    expect(read("sub.txt")).toBeUndefined()
  }, 20_000)

  test("★ going back to a message sent into a running turn doesn't let the model carry on with the rest of that turn", async () => {
    const host = await bench.open()
    fallback = body => user(body).some((text: string) => text.includes("and also")) ? { text: "both" } : { ...write("a.txt", "A"), delayMs: 100 }
    const queue = new TurnQueue(host)
    queue.submit({ text: "make a" })
    await Bun.sleep(50)
    expect(host.steer({ text: "and also b" })).toBe(true)
    await queue.idle()
    const requests = server.requests.length
    await rewindSession(host, rewindPoints(host).at(-1)!.messageID, { conversation: true })
    queue.wake(); await queue.idle()
    expect(server.requests).toHaveLength(requests)
  })

  test("resumed in another process, the files still go back", async () => {
    const first = await threeTurns(), id = first.session.id
    await first.close()
    const host = await bench.open({ sessionID: id })
    await rewindSession(host, rewindPoints(host)[0]!.messageID, { files: true })
    expect([read("a.txt"), read("b.txt")]).toEqual([undefined, undefined])
  })
})

describe("/rewind", () => {
  const ui = (picks: Array<string | undefined | ((labels: string[]) => string | undefined)> = []) => {
    const said: string[] = [], asked: string[][] = [], drafts: string[] = []
    const deps: RewindUI = {
      reply: text => { said.push(text) }, draft: text => { drafts.push(text) },
      choose: async (_label, choices) => {
        asked.push(choices.map(one => one.label))
        const pick = picks.shift()
        const wanted = typeof pick === "function" ? pick(asked.at(-1)!) : pick
        return wanted === undefined ? undefined : choices.find(one => one.label === wanted)!.value
      },
    }
    return { deps, said, asked, drafts, text: () => said.join("\n") }
  }

  test("★ pick a message, see the files, choose what goes back", async () => {
    const host = await threeTurns(), { deps, asked, drafts, text } = ui(["make a", "files and conversation"])
    writeFileSync(join(bench.root, "b.txt"), "mine")
    await rewindCommand("", host, deps)
    expect(asked).toEqual([["say hello", "make b", "make a"], [
      "files and conversation", "files only", "conversation only",
      "files and conversation, overwriting changes made by something else", "files only, overwriting changes made by something else",
    ]])
    expect(text()).toContain("back to before “make a”")
    expect(text()).toMatch(/leave +b\.txt +changed since by something else/)
    expect(text()).toMatch(/remove +a\.txt/)
    expect(text()).toContain("changes made by shell commands are not covered")
    expect(text()).toContain("1 file put back · 8 messages removed")
    expect([read("a.txt"), read("b.txt"), rewindPoints(host).length]).toEqual([undefined, "mine", 0])
    expect(drafts).toEqual(["make a"])
  })

  test.each([[[undefined]], [["make b", undefined]]])("backing out changes nothing (%j)", async picks => {
    const host = await threeTurns(), { deps, text } = ui(picks)
    await rewindCommand("", host, deps)
    expect(text()).toContain("nothing changed")
    expect([read("b.txt"), rewindPoints(host).length]).toEqual(["B", 3])
  })

  test("with no files to put back only the conversation is offered", async () => {
    const host = await threeTurns(), { deps, asked, text } = ui(["say hello", "conversation only"])
    await rewindCommand("", host, deps)
    expect(asked[1]).toEqual(["conversation only"])
    expect(text()).toContain("no file changes recorded from there on")
    expect(rewindPoints(host)).toHaveLength(2)
  })

  test("without a keyboard the steps are commands", async () => {
    const host = await threeTurns(), said: string[] = [], deps = { reply: (text: string) => { said.push(text) } }
    await rewindCommand("", host, deps)
    expect(said[0]).toMatch(/1 +say hello.*\n +2 +make b +just now · 1 file\n +3 +make a/)
    await rewindCommand("2", host, deps)
    expect(said[1]).toMatch(/remove +b\.txt/)
    expect(read("b.txt")).toBe("B")
    for (const wrong of ["9", "x", "2 all", "2 files now", "2 files force please"]) await rewindCommand(wrong, host, deps)
    expect([read("b.txt"), rewindPoints(host).length]).toEqual(["B", 3])
    await rewindCommand("2 files", host, deps)
    expect([read("a.txt"), read("b.txt"), rewindPoints(host).length]).toEqual(["A", undefined, 3])
    await rewindCommand("2 conversation", host, deps)
    expect(rewindPoints(host)).toHaveLength(1)
  })

  test.each<[LanguageChoice, string]>([["zh", "shell 命令造成的改动不包括在内"], ["ja", "シェルコマンドによる変更は対象外です"]])("in %s too, the list says what it leaves out", async (language, sentence) => {
    const host = await threeTurns(), { deps, text } = ui([labels => labels[0], undefined])
    setInterfaceLanguage(language)
    await rewindCommand("", host, deps)
    expect(text()).toContain(sentence)
    expect(text()).not.toMatch(/back to|nothing/)
  })

  test("nothing said yet, nothing to go back to; and the command is offered", async () => {
    const host = await bench.open(), { deps, text } = ui()
    await rewindCommand("", host, deps)
    expect(text()).toContain("nothing to go back to yet")
    expect(complete("/rew", 4)?.items.map(one => one.value)).toEqual(["/rewind"])
  })
})
