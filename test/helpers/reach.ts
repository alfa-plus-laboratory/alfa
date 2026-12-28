/**
 * Which programs, files and connections a source file can reach, read from its text. For
 * test/starts.test.ts.
 *
 * It counts names, not calls: `const go = spawn` is a start as well. What it can't follow
 * (`Bun[name]`, `import * as fs`, `require`) counts under a name of its own, so it is
 * noticed too. Types and comments are gone before it looks, and so are texts: half of the
 * permission code is about commands.
 */
const MODULES: Record<string, RegExp | undefined> = {
  // The names that only read. Whatever Node adds later counts until somebody has looked at it
  fs: /^(?:(?:readFile|readdir|stat|lstat|realpath|readlink|exists|access)(?:Sync)?|constants|readSync|closeSync|createReadStream)$/,
  os: /^/, path: /^/, url: /^/, util: /^/, crypto: /^/, buffer: /^/, zlib: /^/, tty: /^/, async_hooks: /^/, "stream/promises": /^/,
}
const PACKAGES = /^(?:ai|@ai-sdk\/(?:anthropic|openai|openai-compatible|provider|provider-utils)|zod|diff|picocolors)(?:\/|$)/
const HARMLESS_BUN = /^(?:sleep|sleepSync|which|Glob|CryptoHasher|Transpiler|stdin|stringWidth|version)$/
const GLOBALS = new Set(["fetch", "WebSocket", "EventSource", "XMLHttpRequest", "Worker", "eval", "Function", "require"])

/** Name → how often. "spawn without env" = it gets the whole environment of the user */
export type Reached = Record<string, number>

export function reach(source: string): Reached {
  const code = withoutTexts(new Bun.Transpiler({ loader: "ts", target: "bun", deadCodeElimination: false }).transformSync(source))
  const found: Reached = {}, note = (name: string) => { found[name] = (found[name] ?? 0) + 1 }
  /** Local name → what it is called in the module */
  const names = new Map<string, string>()
  /** `import fs from "node:fs"`: the local name, and which of its members only read */
  const whole = new Map<string, RegExp>()
  const body = code.replace(/^(?:import|export)\b([^;]*?)\bfrom\s*"([^"]*)";?|^import\s*"([^"]*)";?/gm, (_all, clause: string | undefined, from: string | undefined, bare: string | undefined) => {
    const name = (from ?? bare)!, plain = name.replace(/^node:/, "").replace(/^fs\/promises$/, "fs")
    if (/^\.|\.(?:md|txt)$/.test(name)) return ""
    if (PACKAGES.test(name)) return ""
    if (plain in MODULES) {
      const reads = MODULES[plain]!
      const braces = /^\s*\{([^}]*)\}\s*$/.exec(clause ?? "")
      if (!braces) { if (!reads.test("")) whole.set(/([\w$]+)\s*$/.exec(clause ?? "")?.[1] ?? plain, reads); return "" }
      for (const each of braces[1]!.split(",").map((one) => one.trim()).filter(Boolean)) {
        const [original, local = original] = each.split(/\s+as\s+/) as [string, string?]
        if (!reads.test(original)) names.set(local!, original)
      }
      return ""
    }
    // Not known to be harmless: child_process, net, dns, sqlite, a package nobody has looked at
    const braces = /\{([^}]*)\}/.exec(clause ?? "")
    if (!braces) { note(`all of ${plain}`); return "" }
    for (const each of braces[1]!.split(",").map((one) => one.trim()).filter(Boolean)) {
      const [original, local = original] = each.split(/\s+as\s+/) as [string, string?]
      names.set(local!, plain === "child_process" ? original : `${plain} ${original}`)
    }
    return ""
  })
  for (const { 0: word, index } of body.matchAll(/(?<![\w$])[A-Za-z_$][\w$]*/g)) {
    const before = body.slice(0, index).trimEnd(), after = body.slice(index + word.length)
    const member = /(?<!\.\.)\.$/.test(before) && !/\bglobalThis\s*\??\.$/.test(before), key = /^\s*:/.test(after) && /[{,]$/.test(before)
    if (word === "import") { if (/^\s*\(/.test(after)) note("import()"); continue }
    if (member || key) continue
    if (whole.has(word)) {
      const which = /^\s*\??\.\s*([\w$]+)/.exec(after)?.[1]
      if (which === undefined || !whole.get(word)!.test(which)) note(which ?? `${word} itself`)
    } else if (word === "Bun") {
      const which = /^\s*\??\.\s*([\w$]+)/.exec(after)?.[1]
      if (which === undefined) note("Bun itself")
      else if (!HARMLESS_BUN.test(which)) { note(`Bun.${which}`); if (/^spawn/.test(which)) withoutEnv(`Bun.${which}`, index) }
    } else if (names.has(word)) {
      note(names.get(word)!)
      if (/^(?:spawn|exec|fork)/.test(names.get(word)!)) withoutEnv(names.get(word)!, index)
    } else if (GLOBALS.has(word)) note(word)
  }
  // A text or a pattern read wrongly would hide the rest of the file
  for (const [one, other] of ["()", "[]", "{}"]) if (body.split(one!).length !== body.split(other!).length) throw new Error(`test/helpers/reach.ts can't read this file: its ${one} and ${other} don't match`)
  return found

  function withoutEnv(name: string, index: number): void {
    const from = body.indexOf("(", index)
    let depth = 0, to = from
    for (; to < body.length; to++) { if (body[to] === "(") depth++; else if (body[to] === ")" && --depth === 0) break }
    if (!/(?<![\w$.])env\b/.test(body.slice(from, to))) note(`${name} without env`)
  }
}

/** Strings, templates and regular expressions emptied; what stands in `${…}` stays. Imports keep their names */
export function withoutTexts(code: string): string {
  let out = "", at = 0
  /** Of the templates around this place: how many braces are open in the innermost `${` */
  const open: number[] = []
  const quoted = (quote: string) => {
    let text = ""
    for (at++; at < code.length && code[at] !== quote; at++) { if (code[at] === "\\") text += code[at++]; text += code[at] }
    at++
    return text
  }
  const template = () => {
    for (; at < code.length; at++) {
      if (code[at] === "\\") { at++; continue }
      if (code[at] === "`") { at++; out += "`"; return }
      if (code[at] === "$" && code[at + 1] === "{") { at += 2; out += "${"; open.push(0); return }
    }
  }
  while (at < code.length) {
    const char = code[at]!
    if (char === '"' || char === "'") {
      const text = quoted(char)
      out += /(?:\bfrom|^import|\nimport)\s*$/.test(out.slice(-12)) ? `"${text}"` : '""'
    } else if (char === "`") { at++; out += "`"; template() }
    else if (char === "}" && open.at(-1) === 0) { open.pop(); at++; out += "}"; template() }
    else if (char === "/" && /(?:^|[(,=:[!&|?{};+\-*%~^<>\n]|\.\.\.|\b(?:return|typeof|case|in|of|do|else|void|delete|throw|new|await|yield))\s*$/.test(out.slice(-12))) {
      let set = false
      for (at++; at < code.length && (set || code[at] !== "/"); at++) { if (code[at] === "\\") at++; else if (code[at] === "[") set = true; else if (code[at] === "]") set = false }
      at++
      out += "/ /"
    } else {
      if (open.length > 0) { if (char === "{") open[open.length - 1]!++; else if (char === "}") open[open.length - 1]!-- }
      out += char
      at++
    }
  }
  return out
}
