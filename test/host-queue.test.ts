/**
 * When the next turn starts. The session is a stand-in whose turns end when the test says
 * so: every rule here is about what arrives in the gaps of a turn.
 */
import { expect, test } from "bun:test"
import { TurnQueue, type QueueHooks, type QueueOptions } from "../src/host/queue.ts"
import type { HostSession, TurnInput, TurnOutcome } from "../src/host/types.ts"

function bench(hooks: QueueHooks = {}, options: QueueOptions = {}) {
  const turns: Array<{ input: TurnInput | undefined; end(outcome?: TurnOutcome): void }> = []
  const state = { busy: false, steered: [] as string[], unanswered: false, agents: false, closing: false, compactions: 0, ratio: 0 }
  let wake = () => {}
  const host = {
    session: { id: "s" },
    runner: { isBusy: () => state.busy },
    steer: (item: TurnInput) => { state.steered.push(item.text); return true },
    onWake: (handler: () => void) => { wake = handler },
    hasUnanswered: () => state.unanswered,
    agentsPending: () => state.agents,
    closing: () => state.closing,
    settleContext: () => {},
    autoCompact: () => { state.compactions++; return false },
    meter: { snapshot: { ratio: 0 } },
    runTurn: (input?: TurnInput) => new Promise<TurnOutcome>(resolve => {
      turns.push({ input, end: (outcome = {}) => { state.busy = false; state.unanswered = false; resolve(outcome) } })
    }),
  }
  const queue = new TurnQueue(host as unknown as HostSession, hooks, options)
  return { queue, turns, state, wake: () => wake(), texts: () => turns.map(turn => turn.input?.text) }
}
const settle = () => Bun.sleep(2)

test("★ a message sent before the running one is stored waits its turn", async () => {
  const { queue, turns, state, texts } = bench()
  queue.submit({ text: "FIRST" })
  await settle()
  // the turn has begun (it may be reading an image) but the runner isn't busy yet
  expect(queue.submit({ text: "SECOND" }, { steer: true })).toBe("queued")
  state.busy = true
  // and one behind it must not overtake it
  expect(queue.submit({ text: "THIRD" }, { steer: true })).toBe("queued")
  expect(state.steered).toEqual([])
  turns[0]!.end(); await settle()
  turns[1]!.end(); await settle()
  turns[2]!.end(); await queue.idle()
  expect(texts()).toEqual(["FIRST", "SECOND", "THIRD"])
})

test("with the runner busy it goes into the running turn, unless the caller wants a turn", async () => {
  const { queue, turns, state, texts } = bench()
  queue.submit({ text: "FIRST" })
  await settle()
  state.busy = true
  expect(queue.submit({ text: "now" }, { steer: true })).toBe("steered")
  expect(queue.submit({ text: "later" })).toBe("queued")
  turns[0]!.end(); await settle(); turns[1]!.end(); await queue.idle()
  expect(state.steered).toEqual(["now"])
  expect(texts()).toEqual(["FIRST", "later"])
})

test("★ an interrupted turn isn't resumed, but a report that came in meanwhile is answered", async () => {
  const { queue, turns, state, wake, texts } = bench()
  queue.submit({ text: "go" }); await settle()
  turns[0]!.end({ interrupted: true })
  state.unanswered = true
  await queue.idle()
  expect(texts()).toEqual(["go"])
  queue.submit({ text: "again" }); await settle()
  wake()
  turns[1]!.end({ interrupted: true })
  state.unanswered = true
  await settle()
  expect(texts()).toEqual(["go", "again", undefined])
  turns[2]!.end(); await queue.idle()
})

test.each<TurnOutcome>([{ error: "refused" }, { hitStepLimit: true }, { verdict: "empty" }])("★ a turn that didn't finish isn't started again, and ends the drain (%o)", async outcome => {
  const { queue, turns, state } = bench()
  state.agents = true
  queue.submit({ text: "go" }); await settle()
  turns[0]!.end(outcome)
  state.unanswered = true
  expect(await queue.drain()).toEqual(outcome)
  expect(turns).toHaveLength(1)
})

test("drain waits for the report of a subagent, and for the answer to it", async () => {
  const { queue, turns, state, wake } = bench()
  state.agents = true
  queue.submit({ text: "go" }); await settle()
  turns[0]!.end()
  let drained = false
  const done = queue.drain().then(() => { drained = true })
  await Bun.sleep(20)
  expect(drained).toBe(false)
  state.agents = false; state.unanswered = true
  wake(); await settle()
  turns[1]!.end()
  await done
  expect(turns[1]!.input).toBeUndefined()
})

test("an item is taken back until it starts", async () => {
  const { queue, turns, texts } = bench()
  queue.submit({ text: "FIRST", id: "1" }); queue.submit({ text: "SECOND", id: "2" }); await settle()
  expect([queue.cancel("1"), queue.cancel("2"), queue.cancel("2")]).toEqual([false, true, false])
  turns[0]!.end(); await queue.idle()
  expect(texts()).toEqual(["FIRST"])
})

test("a hook that throws loses its own item only", async () => {
  const failures: unknown[] = []
  const { queue, turns, texts } = bench({ prepare: async item => { if (item.text === "bad") throw new Error("no"); return item }, failed: error => failures.push(error) })
  queue.submit({ text: "bad" }); queue.submit({ text: "good" }); await settle()
  turns[0]!.end(); await queue.idle()
  expect(texts()).toEqual(["good"])
  expect(failures).toHaveLength(1)
})

test("compaction is looked at after every turn, but not behind the last one of a single run", async () => {
  const shown = bench(), single = bench({}, { compactWhenIdle: false })
  for (const { queue, turns, state } of [shown, single]) {
    queue.submit({ text: "one" }); queue.submit({ text: "two" }); await settle()
    turns[0]!.end(); await settle()
    expect(state.compactions).toBe(1)
    turns[1]!.end(); await queue.idle()
  }
  expect(shown.state.compactions).toBe(2)
  expect(single.state.compactions).toBe(1)
})
