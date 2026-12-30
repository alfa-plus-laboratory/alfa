/**
 * Putting files back. What must hold: the folder looks as it did before the message, and
 * nothing somebody else wrote since is lost without being asked for.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { CheckpointStore } from "../src/session/checkpoint-store.ts"

const S = "session"
let dir: string, root: string, copies: string, store: CheckpointStore
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-undo-")))
  root = join(dir, "work"); copies = join(dir, "copies")
  mkdirSync(root)
  store = new CheckpointStore({ dir: copies })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const at = (name: string) => join(root, name)
const read = (name: string) => existsSync(at(name)) ? readFileSync(at(name), "utf8") : undefined
/** What a tool does: keep, write, say so */
const change = async (message: string, name: string, text: string | null, using = store) => {
  await using.keep(S, message, at(name))
  if (text === null) unlinkSync(at(name))
  else { mkdirSync(join(at(name), ".."), { recursive: true }); writeFileSync(at(name), text) }
  using.wrote(S, at(name))
}
const names = (paths: string[]) => paths.map(path => basename(path)).toSorted()

describe("going back", () => {
  test("★ a message's changes and all later ones are undone: edited, created and deleted files", async () => {
    writeFileSync(at("a"), "a0"); writeFileSync(at("b"), "b0")
    await change("m1", "a", "a1")
    await change("m2", "a", "a2"); await change("m2", "a", "a3"); await change("m2", "new", "n"); await change("m2", "b", null)
    await change("m3", "c", "c")
    expect(store.list(S).map(one => [one.messageID, names(one.files)])).toEqual([["m1", ["a"]], ["m2", ["a", "b", "new"]], ["m3", ["c"]]])

    const plan = await store.rewind(S, "m2", { dryRun: true })
    expect([names(plan.filesChanged), names(plan.removed), plan.skipped]).toEqual([["a", "b", "c", "new"], ["c", "new"], []])
    expect(read("a")).toBe("a3")

    expect(await store.rewind(S, "m2")).toEqual(plan)
    expect([read("a"), read("b"), read("new"), read("c")]).toEqual(["a1", "b0", undefined, undefined])
    expect(store.list(S).map(one => one.messageID)).toEqual(["m1"])
    await store.rewind(S, "m1")
    expect(read("a")).toBe("a0")
  })

  test("a message without copies of its own is a point like any other", async () => {
    await change("m1", "a", "1"); await change("m3", "a", "3")
    await store.rewind(S, "m2")
    expect(read("a")).toBe("1")
  })

  test("★ a subagent of an earlier message edits late: the oldest state in time wins, not the oldest message's", async () => {
    writeFileSync(at("a"), "0")
    await change("m2", "a", "main"); await change("m1", "a", "subagent")
    await store.rewind(S, "m1")
    expect(read("a")).toBe("0")
  })

  test("★ another process carries on with the journal", async () => {
    writeFileSync(at("a"), "0")
    await change("m1", "a", "1")
    const later = new CheckpointStore({ dir: copies })
    await change("m2", "a", "2", later)
    expect(store.list(S)).toHaveLength(2)
    // A line cut off by a crash costs that line
    writeFileSync(join(copies, S, "journal.jsonl"), readFileSync(join(copies, S, "journal.jsonl"), "utf8") + '{"kind":"ke')
    expect((await later.rewind(S, "m1")).skipped).toEqual([])
    expect(read("a")).toBe("0")
  })

  test("folders made for a new file go with it, others stay", async () => {
    mkdirSync(at("old"))
    await change("m1", "old/made/deep/x", "x"); await change("m1", "made/y", "y")
    writeFileSync(at("made/mine"), "mine")
    await store.rewind(S, "m1")
    expect(existsSync(at("old")) && !existsSync(at("old/made"))).toBe(true)
    expect(read("made/mine")).toBe("mine")
  })
})

describe("what somebody else did", () => {
  test("★ a file changed since is reported and left alone, and force puts it back", async () => {
    writeFileSync(at("a"), "0"); writeFileSync(at("b"), "0")
    await change("m1", "a", "1"); await change("m1", "b", "1")
    writeFileSync(at("a"), "the user's own work")
    const result = await store.rewind(S, "m1")
    expect(names(result.filesChanged)).toEqual(["b"])
    expect(result.skipped).toMatchObject([{ path: at("a"), forceable: true, reason: "changed since by something else" }])
    expect(read("a")).toBe("the user's own work")
    // The copy is still there for a second thought
    expect(names((await store.rewind(S, "m1", { force: true })).filesChanged)).toEqual(["a"])
    expect(read("a")).toBe("0")
  })

  test("★ also when we edited the file again on top of it", async () => {
    writeFileSync(at("a"), "0")
    await change("m1", "a", "1")
    writeFileSync(at("a"), "1 + mine")
    await change("m1", "a", "1 + mine + 2")
    expect((await store.rewind(S, "m1")).skipped).toHaveLength(1)
    // From the later message on, nothing of theirs is lost
    await change("m2", "a", "3")
    expect((await store.rewind(S, "m2")).skipped).toEqual([])
    expect(read("a")).toBe("1 + mine + 2")
  })

  test("a deleted file that is back, and a new one that was changed, aren't overwritten or removed", async () => {
    writeFileSync(at("gone"), "0")
    await change("m1", "gone", null); await change("m1", "new", "1")
    writeFileSync(at("gone"), "again"); writeFileSync(at("new"), "edited")
    expect(names((await store.rewind(S, "m1")).skipped.map(one => one.path))).toEqual(["gone", "new"])
    expect([read("gone"), read("new")]).toEqual(["again", "edited"])
  })

  test("a file already back to what it was needs nothing", async () => {
    writeFileSync(at("a"), "0")
    await change("m1", "a", "1")
    writeFileSync(at("a"), "0")
    expect(await store.rewind(S, "m1")).toEqual({ filesChanged: [], removed: [], skipped: [] })
    expect(store.list(S)).toEqual([])
  })
})

describe.skipIf(process.platform === "win32")("modes and links", () => {
  test("the mode comes back, also for a deleted file", async () => {
    writeFileSync(at("run.sh"), "0", { mode: 0o755 }); writeFileSync(at("gone.sh"), "0"); chmodSync(at("gone.sh"), 0o750)
    await change("m1", "run.sh", "1"); await change("m1", "gone.sh", null)
    chmodSync(at("run.sh"), 0o600)
    await store.rewind(S, "m1")
    expect([statSync(at("run.sh")).mode & 0o777, statSync(at("gone.sh")).mode & 0o777]).toEqual([0o755, 0o750])
  })

  test("★ a link stays a link: what it points to is put back, also after it was turned elsewhere", async () => {
    writeFileSync(at("real"), "0"); writeFileSync(at("other"), "other"); symlinkSync("real", at("link"))
    await change("m1", "link", "1")
    expect(names(store.list(S)[0]!.files)).toEqual(["real"])
    unlinkSync(at("link")); symlinkSync("other", at("link"))
    await store.rewind(S, "m1")
    expect([read("real"), read("other"), lstatSync(at("link")).isSymbolicLink()]).toEqual(["0", "other", true])
    // Pointing at nothing yet: the write creates the target, so that is what goes
    symlinkSync("late", at("dangling"))
    await change("m2", "dangling", "x")
    await store.rewind(S, "m2")
    expect([existsSync(at("late")), lstatSync(at("dangling")).isSymbolicLink()]).toEqual([false, true])
  })

  test("★ nothing is written through a link that took the file's or its folder's place", async () => {
    mkdirSync(at("sub")); mkdirSync(at("elsewhere")); writeFileSync(at("sub/a"), "0"); writeFileSync(at("elsewhere/a"), "1"); writeFileSync(at("b"), "0")
    await change("m1", "sub/a", "1"); await change("m1", "b", "1")
    rmSync(at("sub"), { recursive: true }); symlinkSync("elsewhere", at("sub"))
    unlinkSync(at("b")); symlinkSync("elsewhere/a", at("b"))
    const result = await store.rewind(S, "m1", { force: true })
    expect(result.filesChanged).toEqual([])
    expect(result.skipped.map(one => one.forceable)).toEqual([false, false])
    expect(read("elsewhere/a")).toBe("1")
  })

  test("a hard link keeps its other name", async () => {
    writeFileSync(at("a"), "0"); linkSync(at("a"), at("twin"))
    await change("m1", "a", "1")
    await store.rewind(S, "m1")
    expect(read("twin")).toBe("0")
  })

  test("the copies are for their owner only", async () => {
    writeFileSync(at("secret"), "0")
    await change("m1", "secret", "1")
    const folder = join(copies, S)
    expect(statSync(folder).mode & 0o077).toBe(0)
    for (const name of readdirSync(folder)) expect([name, statSync(join(folder, name)).mode & 0o077]).toEqual([name, 0])
  })
})

describe("limits", () => {
  test("★ what wasn't or no longer is copied is said, not passed over", async () => {
    const small = new CheckpointStore({ dir: copies, limits: { fileBytes: 10, sessionBytes: 15 } })
    writeFileSync(at("big"), "x".repeat(11)); writeFileSync(at("a"), "a".repeat(8)); writeFileSync(at("b"), "b".repeat(8))
    await change("m1", "big", "y", small); await change("m1", "a", "1", small); await change("m2", "b", "2", small)
    const result = await small.rewind(S, "m1", { force: true })
    expect(names(result.filesChanged)).toEqual(["b"])
    expect(result.skipped.map(one => [basename(one.path), one.reason])).toEqual([["big", "too large, no copy was kept"], ["a", "the copy was removed to save space"]])
  })

  test("★ a tool that can't be backed up still runs, and the gap shows", async () => {
    // A directory in the content's place: the copy can't be written
    writeFileSync(at("a"), "0")
    const sha = new Bun.CryptoHasher("sha256").update("0").digest("hex")
    mkdirSync(join(copies, S, `${sha}.tmp`), { recursive: true })
    await change("m1", "a", "1")
    expect((await store.rewind(S, "m1")).skipped).toMatchObject([{ path: at("a"), reason: "no copy could be kept" }])
    const file = join(dir, "file"); writeFileSync(file, "")
    await new CheckpointStore({ dir: join(file, "below") }).keep(S, "m1", at("a"))
  })

  test("the sweep takes what is old, ownerless or too much, newest kept first", async () => {
    const ids = ["aa", "bb", "cc", "dd"], hour = 3_600_000, now = Date.now()
    const swept = new CheckpointStore({ dir: copies, limits: { totalBytes: 2_200, maxAgeMs: 10 * hour } })
    for (const [index, id] of ids.entries()) {
      writeFileSync(at(id), id.repeat(300))
      await swept.keep(id, "m1", at(id))
      const time = new Date(now - index * hour)
      utimesSync(join(copies, id, "journal.jsonl"), time, time)
    }
    swept.sweep(id => id !== "bb", now)
    expect(readdirSync(copies).toSorted()).toEqual(["aa", "cc"])
    swept.sweep(() => true, now + 9 * hour)
    expect(readdirSync(copies)).toEqual(["aa"])
    swept.forget(["aa"])
    expect([readdirSync(copies), swept.list("aa")]).toEqual([[], []])
  })

  test("a host's odd session id can't leave the folder", async () => {
    await store.keep("../../out", "m1", at("a"))
    expect(readdirSync(copies)).toHaveLength(1)
    expect(store.list("../../out")).toHaveLength(1)
  })
})
