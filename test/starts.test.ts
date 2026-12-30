/**
 * Every place in src/ that starts a program, writes a file, opens a connection or loads code.
 *
 * The permission gate only guards what is brought in front of it. A new `spawn` somewhere else
 * breaks no test and asks nobody, and that is how it would ship. So the places are listed here,
 * each with the three answers a reviewer needs: who decided that it may happen, which
 * environment a program gets, and which text of the model or of a user reaches it.
 *
 * A second table names who may call the functions that lead there: `runCheck` from a new tool
 * would be a start without a decision, and this file's own scan of names wouldn't see it.
 *
 * What the routes do when somebody has to decide and nobody does is in starts-run.test.ts.
 */
import { describe, expect, test } from "bun:test"
import { dirname, join, normalize, resolve } from "node:path"
import { reach, type Reached } from "./helpers/reach.ts"

interface Place {
  /** What is in the file, as reach() names it, and how often */
  uses: Reached
  /** Who decided. For what no model and no page can bring about: what does bring it about */
  decision: string
  /** For a program: the environment it gets */
  env?: string
  /** Which text from outside gets there, and in what form */
  text: string
}

const OWN = "none: alfa's own files, at a path alfa chooses"
const EDIT = "ctx.ask(edit), after authorizePath() for a place outside the workspace"
const MODEL = "the user's choice of a model; nothing is asked per request"
/** Whoever reads the environment of such a program finds the user's keys in it */
const EVERYTHING = "all of the user's, keys included"

const PLACES: Record<string, Place> = {
  // ── Programs ──
  "src/tool/bash.ts": { uses: { spawn: 1 }, decision: "ctx.ask(bash), one pattern per command", env: "security/shell.ts: plainEnv and lookingGitEnv for a line that only looks, otherwise buildChildEnv; in auto and bypass everything", text: "the model's command line, to the shell" },
  "src/tool/bash/jobs.ts": { uses: { spawn: 1 }, decision: "that of tool/bash.ts, its only caller", env: "as tool/bash.ts made it", text: "the model's command line, to the shell" },
  "src/tool/bash/kill.ts": { uses: { spawn: 1 }, decision: "none: the system's taskkill on Windows, for what alfa started", env: "plainEnv", text: "a process id" },
  "src/agent/check.ts": { uses: { spawn: 1 }, decision: "gate.ask(bash) in host/session-check.ts", env: "as tool/bash.ts", text: "`check` of the user's config or a command alfa knows, to the shell" },
  "src/tool/syntax.ts": { uses: { spawn: 1 }, decision: "ctx.ask(edit) for the edit just made", env: "PATH=/usr/bin:/bin and nothing else", text: "the new content, on stdin of a parser that runs none of it" },
  "src/env/git.ts": { uses: { "Bun.spawnSync": 2 }, decision: "none: alfa's own questions, while it judges a command and for the first message", env: "plainEnv and lookingGitEnv; plainEnv and XDG_CONFIG_HOME to read four settings of the user", text: "file names, behind `--`" },
  "src/fs/ripgrep.ts": { uses: { "Bun.spawn": 2, "Bun.file": 1 }, decision: "ctx.ask(grep), which passes in every mode", env: "plainEnv", text: "the model's pattern, behind `--`, and names attached to their option" },
  "src/cli/mentions.ts": { uses: { "Bun.spawn": 1 }, decision: "none: the list behind `@`, when the terminal opens and after each turn", env: "plainEnv", text: "none" },
  "src/host/attachments.ts": { uses: { "Bun.spawn": 3, "Bun.write": 1, writeFileSync: 1, mkdirSync: 2, rmSync: 4 }, decision: "the user: ctrl-v, or an image in the line they sent", env: "plainEnv, and what leads to the user's screen", text: "the absolute path of the image, as one argument" },
  "src/env/hangup.ts": { uses: { "bun:ffi dlopen": 1 }, decision: "none: the system library of macOS, one question about a signal, once at the start", text: "none" },
  "src/security/sandbox.ts": { uses: { "Bun.spawnSync": 1, mkdirSync: 1 }, decision: "none: one trial run of bwrap or sandbox-exec, when the terminal opens or the sandbox is on. The folder is .git/hooks, to be mounted read-only", env: "plainEnv", text: "none" },
  "src/security/ssh.ts": { uses: { spawn: 1 }, decision: "gate.ask(ssh), then the user for each host (SshHostAccess)", env: "buildChildEnv and SSH_AUTH_SOCK; in auto and bypass everything", text: "a checked host name, and the model's command for the other side" },
  "src/mcp/transport.ts": { uses: { spawn: 1 }, decision: "the user's own config; for a server of the project `/mcp trust`, bound to its definition", env: "buildChildEnv and what the definition adds", text: "the definition" },

  // ── Code ──
  "src/extension/api.ts": { uses: { "import()": 1 }, decision: "the user's config, with the hash of the file", text: "none; a tool in it goes through ctx.ask(extension)" },

  // ── Connections ──
  "src/tool/web/fetch.ts": { uses: { fetch: 1 }, decision: "ctx.ask(webfetch)", text: "the model's address" },
  "src/tool/web/search.ts": { uses: { fetch: 3 }, decision: "ctx.ask(websearch)", text: "the model's query, to a fixed address" },
  "src/tool/web/url.ts": { uses: { "dns/promises lookup": 1 }, decision: "ctx.ask(webfetch); before it only the name itself is looked at", text: "the host name in the model's address" },
  "src/mcp/http.ts": { uses: { fetch: 1 }, decision: "as mcp/transport.ts; ctx.ask(mcp) for each call of a tool", text: "the definition's address, the model's arguments as JSON" },
  "src/llm/transport.ts": { uses: { fetch: 1, "Bun.connect": 1 }, decision: MODEL, text: "the conversation" },
  "src/llm/providers/anthropic.ts": { uses: { fetch: 1 }, decision: MODEL, text: "none: a property of fetch, passed on" },
  "src/llm/providers/openai.ts": { uses: { fetch: 1 }, decision: MODEL, text: "none: a property of fetch, passed on" },
  "src/llm/providers/openai-compat.ts": { uses: { fetch: 1 }, decision: MODEL, text: "none: a property of fetch, passed on" },
  "src/llm/probe.ts": { uses: { fetch: 1 }, decision: MODEL, text: "the name of the model" },
  "src/llm/discover.ts": { uses: { fetch: 1 }, decision: "the user in the setup, or `alfa host discover|configure|probe`", text: "the address that was typed" },
  "src/update/release.ts": { uses: { fetch: 1 }, decision: "none: once a day when a terminal session opens; `alfa upgrade`", text: "none" },
  "src/update/upgrade.ts": { uses: { fetch: 2, open: 1, createWriteStream: 1, chmodSync: 1, renameSync: 4, rmSync: 3 }, decision: "the user: `alfa upgrade` or /upgrade", text: "the tag of the release, checked by parseTag()" },

  // ── Files the user works with ──
  "src/tool/edit.ts": { uses: { "Bun.write": 1, "Bun.file": 1 }, decision: EDIT, text: "the model's text" },
  "src/tool/write.ts": { uses: { "Bun.write": 1, "Bun.file": 1 }, decision: EDIT, text: "the model's text" },
  "src/tool/apply-patch.ts": { uses: { writeFileSync: 1, renameSync: 1, linkSync: 1, unlinkSync: 2, chmodSync: 1, chownSync: 1 }, decision: EDIT, text: "the model's text" },
  "src/tool/memory.ts": { uses: { writeFileSync: 1, rmSync: 1 }, decision: "ctx.ask(memory), which asks in confirm, is refused in plan and passes in every other mode", text: "the model's note, in .alfa/memory under a name made of letters and digits" },
  "src/session/checkpoint-store.ts": { uses: { writeFileSync: 3, appendFileSync: 1, renameSync: 2, unlinkSync: 1, rmSync: 3, rmdirSync: 1, mkdirSync: 1, chmodSync: 1 }, decision: "copies: the edit they are made for. Putting them back: the user's /rewind, or the host's rewind_files", text: "none" },
  "src/prompt/init.ts": { uses: { writeFileSync: 1 }, decision: "the user's /init; an existing file stays", text: "none" },
  "src/host/session-report.ts": { uses: { writeFileSync: 1 }, decision: "the user's --report", text: "none" },

  // ── alfa's own files ──
  "src/tool/fit.ts": { uses: { writeFileSync: 1 }, decision: OWN, text: "output that was too long" },
  "src/tool/bash/output.ts": { uses: { createWriteStream: 1 }, decision: OWN, text: "output that was too long" },
  "src/host/stream-tasks.ts": { uses: { writeFileSync: 1, appendFileSync: 2, rmSync: 1 }, decision: OWN, text: "output of background commands" },
  "src/session/store.ts": { uses: { openSync: 1, "bun:sqlite Database": 1 }, decision: OWN, text: "the conversation, as bound parameters" },
  "src/security/access.ts": { uses: { mkdtempSync: 1, rmSync: 1, writeFileSync: 1, renameSync: 1 }, decision: "the user's answer to a question about a folder; the temporary folder is alfa's own", text: "none" },
  "src/permission/approvals.ts": { uses: { writeFileSync: 1, renameSync: 1 }, decision: "the user's \"always\"", text: "the rules that were shown" },
  "src/config/config.ts": { uses: { writeFileSync: 1, renameSync: 1 }, decision: "the user in a menu or a command, or `alfa host configure`", text: "none" },
  "src/config/auth.ts": { uses: { writeFileSync: 1, renameSync: 1, chmodSync: 1, unlinkSync: 1 }, decision: "the user in the setup, or `alfa host configure`", text: "none" },
  "src/update/check.ts": { uses: { writeFileSync: 1 }, decision: OWN, text: "none" },
  "src/cli/history.ts": { uses: { writeFileSync: 1, appendFileSync: 1 }, decision: OWN, text: "the lines the user typed" },
  "src/cli/reset.ts": { uses: { rmSync: 1 }, decision: "the user's /reset confirm", text: "none" },
  "src/cli/uninstall.ts": { uses: { rmSync: 2, renameSync: 1 }, decision: "the user's `alfa uninstall confirm`", text: "none" },
  "src/util/log.ts": { uses: { appendFileSync: 1 }, decision: "the user's ALFA_DEBUG=1", text: "messages, without known keys" },
  "src/util/xdg.ts": { uses: { chmodSync: 1, unlinkSync: 1 }, decision: OWN, text: "none" },

  // ── Said to write, but it doesn't by itself ──
  "src/fs/dir.ts": { uses: { mkdir: 1, mkdirSync: 1 }, decision: "that of whoever needs the folder", text: "none" },
  "src/fs/binary.ts": { uses: { openSync: 1 }, decision: "none: opens for reading", text: "none" },
  "src/tool/read.ts": { uses: { "Bun.file": 1 }, decision: "ctx.ask(read)", text: "none: only read" },
  "src/cli/keyboard.ts": { uses: { writeSync: 1 }, decision: "none: nothing at all to stdout, to see whether the terminal is still there", text: "none" },
}

/** Function → who may call it. A new caller is a new way to a start or a connection */
const DOORS: Record<string, string[]> = {
  "src/agent/check.ts#runCheck": ["src/host/session-check.ts"],
  "src/tool/bash/jobs.ts#start": ["src/tool/bash.ts"],
  "src/tool/bash/jobs.ts#adopt": ["src/tool/bash.ts"],
  "src/tool/syntax.ts#syntaxReport": ["src/tool/apply-patch.ts", "src/tool/edit.ts", "src/tool/write.ts"],
  "src/env/git.ts#gitThatLooks": ["src/prompt/git.ts"],
  "src/env/git.ts#GitOfLine": ["src/permission/quiet.ts"],
  "src/env/installed.ts#installed": ["src/env/git.ts", "src/fs/ripgrep.ts", "src/host/attachments.ts", "src/security/sandbox.ts", "src/tool/syntax.ts"],
  "src/env/installed.ts#startable": ["src/mcp/transport.ts"],
  "src/fs/ripgrep.ts#grep": ["src/tool/grep.ts"],
  "src/fs/ripgrep.ts#ripgrepPath": ["src/cli/mentions.ts"],
  "src/host/attachments.ts#collectImages": ["src/host/session-turn.ts"],
  "src/host/attachments.ts#saveClipboardImage": ["src/cli/interactive.ts"],
  "src/host/attachments.ts#saveDataImages": ["src/cli/interactive.ts", "src/host/session-turn.ts"],
  "src/security/sandbox.ts#sandboxShell": ["src/security/shell.ts"],
  "src/security/shell.ts#shellFor": ["src/agent/check.ts", "src/tool/bash.ts"],
  "src/security/ssh.ts#runSsh": ["src/host/session-tools.ts"],
  "src/mcp/transport.ts#openTransport": ["src/mcp/manager.ts"],
  "src/mcp/transport.ts#stdioTransport": [],
  "src/mcp/http.ts#httpTransport": ["src/mcp/transport.ts"],
  "src/extension/api.ts#Extensions": ["src/host/session.ts"],
  "src/tool/web/fetch.ts#fetchUrl": ["src/tool/webfetch.ts"],
  "src/tool/web/search.ts#search": ["src/tool/websearch.ts"],
  "src/tool/web/url.ts#resolveTarget": ["src/tool/web/fetch.ts", "src/tool/webfetch.ts"],
  "src/llm/discover.ts#discoverEndpoint": ["src/host/ops.ts"],
  "src/llm/discover.ts#discoverModels": ["src/cli/providers.ts"],
  "src/update/release.ts#latestRelease": ["src/update/check.ts", "src/update/upgrade.ts"],
  "src/update/check.ts#checkForUpdate": ["src/cli/banner.ts"],
  "src/update/upgrade.ts#upgrade": ["src/cli/slash-upgrade.ts", "src/cli/subcommands.ts"],
  // Who chooses an environment
  "src/env/whitelist.ts#plainEnv": ["src/cli/mentions.ts", "src/env/git.ts", "src/fs/ripgrep.ts", "src/host/attachments.ts", "src/security/sandbox.ts", "src/security/shell.ts", "src/tool/bash/kill.ts"],
  "src/env/whitelist.ts#buildChildEnv": ["src/mcp/transport.ts", "src/security/sandbox.ts", "src/security/shell.ts", "src/security/ssh.ts", "src/tool/bash/jobs.ts"],
}

const root = resolve(import.meta.dir, "..")
const files = new Map(await Promise.all([...new Bun.Glob("src/**/*.ts").scanSync(root)].map((each) => each.replaceAll("\\", "/")).sort().map(async (each) => [each, await Bun.file(join(root, each)).text()] as const)))

const HOW = "Can it go through a place that is already in the list, such as the bash or edit tool, gitThatLooks() or saveOutput()? Then do that. " +
  "Otherwise bring it in front of the gate first (ctx.ask in a tool, gate.ask elsewhere), give a program plainEnv() if nobody looked at the call and buildChildEnv() if somebody did, " +
  "and add the file to PLACES in test/starts.test.ts with its decision, its environment and the text that reaches it."

describe("what can reach the world outside", () => {
  test("★ every start of a program, write, connection and load of code is in the list", () => {
    const problems: string[] = []
    for (const [file, source] of files) {
      const found = reach(source), known = PLACES[file]?.uses ?? {}
      for (const name of new Set([...Object.keys(found), ...Object.keys(known)])) {
        const now = found[name] ?? 0, before = known[name] ?? 0
        if (name.endsWith(" without env") && now > before) problems.push(`${file} starts a program and names no environment for it (${name}), so it gets every key the user has set. Pass \`env\`: plainEnv() if nobody looked at the call, buildChildEnv() if somebody did.`)
        else if (now > before) problems.push(`${file} has ${name} ${now} times, and the list in test/starts.test.ts knows of ${before}. ${HOW}`)
        else if (now < before) problems.push(`${file} has ${name} ${now} times, and the list in test/starts.test.ts still says ${before}. Take it out there, so that the next one is noticed.`)
      }
    }
    for (const file of Object.keys(PLACES)) if (!files.has(file)) problems.push(`${file} is in the list in test/starts.test.ts and no longer exists. Take it out, or put its new name there.`)
    expect(problems.join("\n\n")).toBe("")
  })

  test("★ the functions that lead there have no new callers", () => {
    const callers = new Map<string, Set<string>>()
    for (const [file, source] of files) {
      const code = new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(source)
      const from = (path: string) => normalize(join(dirname(file), path)).replaceAll("\\", "/")
      for (const [, names, path] of code.matchAll(/^(?:import|export)\s*\{([^}]*)\}\s*from\s*"(\.[^"]*)"/gm)) for (const name of names!.split(",")) {
        const door = `${from(path!)}#${name.trim().split(/\s+as\s+/)[0]}`
        callers.set(door, (callers.get(door) ?? new Set()).add(file))
      }
      // `import * as jobs`: any of them
      for (const [, path] of code.matchAll(/^(?:import|export)\s*\*[^"]*"(\.[^"]*)"/gm)) for (const door of Object.keys(DOORS)) if (door.startsWith(`${from(path!)}#`)) callers.set(door, (callers.get(door) ?? new Set()).add(file))
    }
    const problems = Object.entries(DOORS).flatMap(([door, known]) => {
      const [module, name] = door.split("#") as [string, string], now = [...callers.get(door) ?? []]
      if (!new RegExp(`export (?:async )?(?:function|class|const) ${name}\\b`).test(files.get(module) ?? "")) return [`${door} is in DOORS in test/starts.test.ts and no longer exists. Take it out, or put its new name there.`]
      return [
        ...now.filter((file) => !known.includes(file)).map((file) => `${file} now calls ${name}() of ${module}, which starts a program, opens a connection or chooses an environment. Make sure that the gate has decided before that call, as it has for ${known[0] ?? "nobody so far"}, and add the file to DOORS in test/starts.test.ts.`),
        ...known.filter((file) => !now.includes(file)).map((file) => `${file} no longer calls ${name}() of ${module}. Take it out of DOORS in test/starts.test.ts, so that the next one is noticed.`),
      ]
    })
    expect(problems.join("\n\n")).toBe("")
  })

  test("every place says who decides and what gets there, and a program also its environment", () => {
    for (const [file, { uses, decision, env, text }] of Object.entries(PLACES)) {
      expect([file, decision !== "", text !== ""]).toEqual([file, true, true])
      if (Object.keys(uses).some((name) => /spawn/i.test(name))) expect([file, env === undefined ? "says nothing about the environment" : "ok"]).toEqual([file, "ok"])
      // The two have to agree, or the list reassures where it should warn
      if (Object.keys(uses).some((name) => name.endsWith(" without env"))) expect([file, env]).toEqual([file, EVERYTHING])
    }
  })
})

describe("the scan behind it", () => {
  test("★ sees a start however it is written", () => {
    for (const [source, name] of [
      ["Bun.spawn(['x'], { env: {} })", "Bun.spawn"], ["const { spawn } = Bun", "Bun itself"], ["Bun[key](['x'])", "Bun itself"], ["await Bun.$`ls`", "Bun.$"], ["import { $ } from 'bun'\n$`ls`", "bun $"],
      ["import { exec as go } from 'node:child_process'\ngo('x')", "exec"], ["import { spawn } from 'child_process'\nconst go = spawn", "spawn"], ["import * as cp from 'node:child_process'\ncp.exec('x')", "all of child_process"],
      ["import { execa } from 'execa'\nexeca('x')", "execa execa"], ["import x from 'some-package'", "all of some-package"], ["import 'some-package'", "all of some-package"], ["const x = require('child_process')", "require"], ["await import(name)", "import()"], ["new Worker('x')", "Worker"], ["new Function('x')()", "Function"],
      ["import { writeFile } from 'node:fs/promises'\nawait writeFile('x', 'y')", "writeFile"], ["import fs from 'node:fs'\nfs.rmSync('x')", "rmSync"], ["import * as fs from 'node:fs'\nfs.promises.rm('x')", "promises"], ["import { cpSync } from 'fs'\ncpSync('a', 'b')", "cpSync"],
      ["globalThis.fetch('x')", "fetch"], ["const go = fetch", "fetch"], ["new WebSocket('x')", "WebSocket"], ["import { connect } from 'node:net'\nconnect(1)", "net connect"], ["`${fetch('x')}`", "fetch"], ["[.../a/.test(x) ? [fetch(x)] : []]", "fetch"],
    ] as const) expect([source, Object.keys(reach(source))]).toEqual([source, expect.arrayContaining([name])])
  })

  test("★ and whether a program is given an environment", () => {
    expect(reach("Bun.spawn(['x'], { cwd })")).toEqual({ "Bun.spawn": 1, "Bun.spawn without env": 1 })
    expect(reach("import { spawn } from 'node:child_process'\nspawn('x', [f(1)], { env: plainEnv() })\nspawn('y', [], { stdio: 'pipe' })")).toEqual({ spawn: 2, "spawn without env": 1 })
  })

  test("takes no text, comment, type or name of somebody else's for one", () => {
    for (const source of ["// spawn(fetch)\nconst a = 'fetch(1)', b = `eval(1)`, c = /\\bfetch\\(|[/]eval/", "type A = typeof fetch\ninterface B { fetch: typeof fetch }", "tool.fetch(1); const a = { fetch: 1 }", "import { readFileSync, existsSync as there } from 'node:fs'\nreadFileSync('a'); there('b')", "import type { ChildProcess } from 'node:child_process'\nlet a: ChildProcess", "await Bun.sleep(1); Bun.which('x')"]) expect([source, reach(source)]).toEqual([source, {}])
  })

  // One NUL character makes grep pass over a whole file, and with it over the start in there
  test("no file hides from a search for text", () => {
    expect([...files].filter(([, source]) => source.includes("\0")).map(([file]) => file)).toEqual([])
  })
})
