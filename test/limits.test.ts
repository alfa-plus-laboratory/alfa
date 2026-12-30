/**
 * What a window allows. A wrong number here raises no error: a session compacts too early
 * for ever, or a prompt that counts as fitting is refused by the server.
 */
import { expect, test } from "bun:test"
import { contextLimits, usable } from "../src/agent/limits.ts"

test.each([
  // context, configured output → maxOutput, compactAt, toolResultTokens, keepRecent, read lines
  ["16K", 16_384, 4_096, 4_096, 10_276, 1_500, 2_500, 120],
  ["32K", 32_768, 16_000, 6_144, 23_112, 3_000, 5_000, 200],
  ["64K", 65_536, 16_000, 10_240, 49_784, 5_000, 10_000, 400],
  ["128K", 131_072, 32_000, 16_384, 106_176, 8_000, 16_000, 800],
  ["160K", 160_000, 32_000, 16_384, 135_104, 8_000, 16_000, 800],
  ["200K", 200_000, 32_000, 32_000, 133_200, 65_000, 12_000, 2_000],
  ["256K", 256_000, 32_000, 32_000, 183_600, 65_000, 12_000, 2_000],
  ["1M", 1_000_000, 64_000, 64_000, 810_000, 65_000, 12_000, 2_000],
] as const)("%s", (_name, context, output, maxOutput, compactAt, toolResultTokens, keepRecent, lines) => {
  const limits = contextLimits({ context, output })
  expect(limits).toMatchObject({ context, maxOutput, compactAt, toolResultTokens, keepRecent })
  expect(limits.read.lines).toBe(lines)
})

test("the gauge is full where a small window compacts, and a tenth later in a large one", () => {
  for (const context of [16_384, 32_768, 65_536, 131_072, 160_000]) {
    const limit = { context, output: 16_000 }
    expect(usable(limit)).toBe(contextLimits(limit).compactAt)
  }
  expect([usable({ context: 200_000, output: 32_000 }), usable({ context: 1_000_000, output: 64_000 })]).toEqual([148_000, 900_000])
})

test("★ from 200K up nothing changed: the formula written out as it was", () => {
  for (const context of [200_000, 256_000, 272_000, 400_000, 1_000_000, 2_000_000]) for (const output of [4_096, 32_000, 64_000, 128_000]) {
    const budget = Math.max(0, context - Math.max(Math.ceil(context * 0.1), output + 20_000))
    expect(usable({ context, output })).toBe(budget)
    const { compactAt } = contextLimits({ context, output })
    for (const used of [compactAt - 1, compactAt]) expect(used >= compactAt).toBe(used >= budget * 0.9)
  }
})

test("★ a window compacts in time: a capped result and a whole reply still fit behind it", () => {
  for (let context = 16_384; context < 200_000; context += 997) {
    const { compactAt, toolResultTokens, maxOutput } = contextLimits({ context, output: 32_000 })
    expect(compactAt + toolResultTokens + maxOutput).toBeLessThanOrEqual(context)
    expect(compactAt / context).toBeGreaterThan(0.6)
  }
})

test("a tier starts at the round number: 32,000 and 32,768 are both a 32K window", () => {
  for (const [round, binary] of [[32_000, 32_768], [64_000, 65_536], [128_000, 131_072]] as const) {
    expect(contextLimits({ context: round, output: 32_000 }).read).toEqual(contextLimits({ context: binary, output: 32_000 }).read)
  }
  expect(contextLimits({ context: 63_999, output: 32_000 }).read.lines).toBe(200)
})

test("a smaller configured output is kept, and gives its room to the history", () => {
  expect(contextLimits({ context: 32_768, output: 2_048 })).toMatchObject({ maxOutput: 2_048, compactAt: 27_208 })
})
