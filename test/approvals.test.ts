/**
 * Persisting "don't ask again" to disk.
 *
 * Behind every assertion in this file is a real way it failed: a rule approved in repo
 * A taking effect in repo B, a broken json keeping the program from starting, a
 * hand-edited file conjuring up an allow-everything rule.
 */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { forgetApprovals, loadApprovals, rememberApprovals, toRuleset } from "../src/permission/approvals.ts"
import { PermissionGate } from "../src/permission/gate.ts"
import type { Ruleset } from "../src/permission/rules.ts"
import type { AskDecision } from "../src/tool/types.ts"

function scratch(): string {
  return join(mkdtempSync(join(tmpdir(), "apc-approvals-")), "approvals.json")
}

describe("persisting to disk", () => {
  test("what is saved reads back", () => {
    const path = scratch()
    rememberApprovals("/repo/a", [{ permission: "bash", pattern: "npm run build *", action: "allow" }], path)
    const back = loadApprovals("/repo/a", path)
    expect(back.map((one) => one.pattern)).toEqual(["npm run build *"])
    expect(back[0]!.permission).toBe("bash")
  })

  test("★ scoped per workspace — approved in A never applies in B", () => {
    // Paths in rules are workspace-relative: both repos have a src/, and mixing them up
    // means allowing, in repo B, a directory the user has never looked at
    const path = scratch()
    rememberApprovals("/repo/a", [{ permission: "edit", pattern: "src/*", action: "allow" }], path)
    expect(loadApprovals("/repo/b", path)).toEqual([])
    expect(loadApprovals("/repo/a", path)).toHaveLength(1)
  })

  test("saving the same rule twice doesn't duplicate it", () => {
    const path = scratch()
    const rule: Ruleset = [{ permission: "bash", pattern: "npm test *", action: "allow" }]
    rememberApprovals("/repo", rule, path)
    rememberApprovals("/repo", rule, path)
    expect(loadApprovals("/repo", path)).toHaveLength(1)
  })

  test("only allow is stored — deny never gets in", () => {
    const path = scratch()
    rememberApprovals("/repo", [{ permission: "bash", pattern: "rm *", action: "deny" }], path)
    expect(loadApprovals("/repo", path)).toEqual([])
  })

  test("★ a rule from before that covers more than was shown is asked for again", () => {
    const path = scratch()
    const stored = ["FOO=1 *", "python -c *", "git -C *", "FOO=1 npm test *", "npm run build *", "git commit *", "make *", "python -c print(1)"]
    writeFileSync(path, JSON.stringify({ version: 1, workspaces: { "/repo": stored.map((pattern) => ({ permission: "bash", pattern, time: 1 })) } }))
    expect(loadApprovals("/repo", path).map((one) => one.pattern)).toEqual(["npm run build *", "git commit *", "python -c print(1)"])
  })

  // What 0.19 stored for `python3 -c …`, `node x.js`, `rm x` and the like
  test("★ of the records of 0.19 only those for tests, builds and commits are left", () => {
    const path = scratch()
    const broad = ["python3 *", "node *", "npx *", "bash *", "sudo *", "make *", "rm *", "git push *", "terraform apply *", "npm publish *", "docker *", "docker build *", "find *", "sed *", "cp *", "git *", "git fetch *", "tar *", "npx tsc *", "mise *", "npm *", "npm run *", "npm run deploy *", "make release *"]
    const fine = ["npm test *", "pnpm run build *", "bun test *", "git commit *", "git add *", "cargo test *", "go test *", "pytest *", "python3 -m pytest *", "make build *", "mise run test", "npx cross-env A=1 jest"]
    writeFileSync(path, JSON.stringify({ version: 1, workspaces: { "/repo": [...broad, ...fine].map((pattern) => ({ permission: "bash", pattern, time: 1 })) } }))
    expect(loadApprovals("/repo", path).map((one) => one.pattern)).toEqual(fine)
  })

  test("★ a hand-edited permission:* is always dropped", () => {
    // This would allow **every tool added in the future**, including ones the user has
    // never seen
    const path = scratch()
    writeFileSync(
      path,
      JSON.stringify({ version: 1, workspaces: { "/repo": [{ permission: "*", pattern: "*", time: 1 }] } }),
    )
    expect(loadApprovals("/repo", path)).toEqual([])
  })

  test("a corrupt file counts as empty, no throw", () => {
    const path = scratch()
    writeFileSync(path, "{ not json")
    expect(loadApprovals("/repo", path)).toEqual([])
  })

  test("a missing file doesn't throw either", () => {
    expect(loadApprovals("/repo", join(tmpdir(), "apc-does-not-exist", "approvals.json"))).toEqual([])
  })

  test("forget clears only this workspace", () => {
    const path = scratch()
    rememberApprovals("/repo/a", [{ permission: "bash", pattern: "npm run a *", action: "allow" }], path)
    rememberApprovals("/repo/b", [{ permission: "bash", pattern: "npm run b *", action: "allow" }], path)
    expect(forgetApprovals("/repo/a", path)).toBe(1)
    expect(loadApprovals("/repo/a", path)).toEqual([])
    expect(loadApprovals("/repo/b", path)).toHaveLength(1)
  })

  test("toRuleset only ever fills in allow as the action", () => {
    const rules = toRuleset([{ permission: "bash", pattern: "ls *", time: 0 }])
    expect(rules).toEqual([{ permission: "bash", pattern: "ls *", action: "allow" }])
  })
})

describe("the gate side", () => {
  /** Records how many times the gate asked and what it asked to save */
  function makeGate(answer: AskDecision) {
    let asked = 0
    const saved: Ruleset = []
    const gate = new PermissionGate(
      async () => {
        asked += 1
        return answer
      },
      { remember: (rules) => saved.push(...rules) },
    )
    return { gate, saved, asks: () => asked }
  }

  test("★ only always is persisted, once is not", async () => {
    const once = makeGate("once")
    await once.gate.ask({ permission: "bash", patterns: ["npm run build"], metadata: { command: "npm run build" } })
    expect(once.saved).toEqual([])

    const always = makeGate("always")
    await always.gate.ask({ permission: "bash", patterns: ["npm run build"], metadata: { command: "npm run build" } })
    // What is saved is the **narrowed** rule, not this command verbatim — see narrowAlways
    expect(always.saved).toEqual([{ permission: "bash", pattern: "npm run build *", action: "allow" }])
  })

  test("a line with a command inside another saves nothing at all", async () => {
    const gate = makeGate("always")
    await gate.gate.ask({ permission: "bash", patterns: ["echo $(cat x)"], metadata: { command: "echo $(cat x)" } })
    expect(gate.saved).toEqual([])
  })

  test("★ once restored it stops asking — that's the whole point of 'remember'", async () => {
    const first = makeGate("always")
    await first.gate.ask({ permission: "bash", patterns: ["npm run build"], metadata: { command: "npm run build" } })

    // Open a new gate (= one restart) and load back what was saved
    const next = makeGate("reject")
    next.gate.restoreApproved(toRuleset(first.saved.map((r) => ({ ...r, time: 0 }))))
    await next.gate.ask({ permission: "bash", patterns: ["npm run build -- --force"], metadata: { command: "npm run build -- --force" } })
    expect(next.asks()).toBe(0)
  })

  test("★ a wide rule is no yes to an option that makes it other work, nor to anything it isn't stored for", async () => {
    const { gate, asks } = makeGate("once")
    gate.restoreApproved(["mise *", "go test *", "mise run lint", "npm test *"].map((pattern) => ({ permission: "bash", pattern, action: "allow" as const })))
    for (const [command, asked] of [["go test ./...", 0], ["go test -run X -v ./pkg", 0], ["mise run lint", 0], ["mise run lint --fix", 1], ["mise exec -- node x.js", 2], ["go test -exec ./x ./...", 3], ["npm test -- --watch=false src", 3], ["npm test --script-shell=./x", 4]] as const) {
      await gate.ask({ permission: "bash", patterns: [command], metadata: { command: command } })
      expect([command, asks()]).toEqual([command, asked])
    }
  })

  test("restoreApproved rejects deny — saved data can't overturn the gate's verdict", () => {
    const gate = new PermissionGate(async () => "reject")
    gate.restoreApproved([{ permission: "bash", pattern: "ls *", action: "deny" }])
    expect(gate.listApproved()).toEqual([])
  })

  test("forgetApproved returns how many it cleared", () => {
    const gate = new PermissionGate(async () => "reject")
    gate.restoreApproved([
      { permission: "bash", pattern: "a *", action: "allow" },
      { permission: "bash", pattern: "b *", action: "allow" },
    ])
    expect(gate.forgetApproved()).toBe(2)
    expect(gate.listApproved()).toEqual([])
  })
})
