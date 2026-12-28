import { describe, expect, test } from "bun:test"
import { IDENTICAL, NoMatchError, replace } from "../src/tool/edit/replace.ts"
import {
  bomJoin,
  bomSplit,
  convertToLineEnding,
  decodeWithBomStrict,
  detectLineEnding,
  keepLineEndings,
  normalizeLineEndings,
} from "../src/tool/edit/line-ending.ts"

const all = { replaceAll: true, path: "a.txt" }
const text = (...lines: string[]) => lines.join("\n") + "\n"

describe("preconditions", () => {
  test("the identical check comes before the empty check", () => {
    // when both hold, it must report identical — with the order reversed the model gets a
    // misleading hint
    expect(() => replace("x", "", "")).toThrow(IDENTICAL)
  })

  test("empty oldString says what it is for", () => {
    expect(() => replace("x", "", "y", { path: "a.txt" })).toThrow("a.txt exists, and an empty oldString only creates a new file")
  })

  // An empty candidate scattered a whole file once: "".indexOf is always 0, and
  // replaceAll("", x) puts a copy of x between every two characters
  test("★ whitespace oldString + replaceAll must report not found, never scatter the file", () => {
    const file = "line one\n\nline two\n"
    expect(() => replace(file, "\t", "  ", all)).toThrow("oldString is only white space, and a.txt has none like it")
    expect(replace(file, " ", "  ", all).content).toBe("line  one\n\nline  two\n") // real spaces: still replaces
  })

  test("★ when the file really has tabs, replacement works as usual", () => {
    expect(replace("\tindented\n", "\t", "  ", all).content).toBe("  indented\n")
  })
})

describe("exact match", () => {
  test("a unique one, with the lines it changed", () => {
    expect(replace("const a = 1\nconst b = 2\n", "const b = 2", "const b = 3\nconst c = 4")).toEqual({
      content: "const a = 1\nconst b = 3\nconst c = 4\n", match: "exact", replacements: 1, lines: { from: 2, to: 3 },
    })
  })

  test("several of them are listed with their lines", () => {
    expect(() => replace("dup\nx\ndup\n", "dup", "y", { path: "a.txt" })).toThrow(
      "oldString occurs 2 times in a.txt, at lines 1 and 3. To change one, add the line above or below it to oldString and newString. To change all, set replaceAll to true.",
    )
    expect(() => replace(text(...Array<string>(14).fill("dup")), "dup", "y")).toThrow("at lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 4 more")
  })

  test("replaceAll changes them all", () => {
    const result = replace("dup\ndup\n", "dup", "x", all)
    expect(result).toMatchObject({ content: "x\nx\n", replacements: 2, lines: { from: 1, to: 2 } })
  })

  // `$$`, `$&`, "$`" and `$'` are patterns to String.replaceAll. A shell script lost a dollar
  // and `$'` pasted the rest of the file into the line, both reported as success
  test("★ newString is taken as it is, also with dollar signs in it", () => {
    expect(replace("echo PID\nkill PID\n", "PID", "$$", all).content).toBe("echo $$\nkill $$\n")
    expect(replace('a = "X"\nb = "X"\n', "X", "cost: $'5 $& $` $1", all).content).toBe('a = "cost: $\'5 $& $` $1"\nb = "cost: $\'5 $& $` $1"\n')
    expect(replace("kill PID\n", "PID", "$$").content).toBe("kill $$\n")
  })

  test("an exact match wins over one with other white space", () => {
    expect(replace("a\n  hello   \nb\n", "hello", "world")).toMatchObject({ content: "a\n  world   \nb\n", match: "exact" })
  })
})

describe("only the indentation differs", () => {
  const python = text("class A:", "    def f(self):", "        if self.x:", "            return 1", "        return 2")

  // newString went in as it was sent, so a method body landed in column 0, and the model was
  // told that the edit had been applied
  test("★ newString moves with oldString", () => {
    const result = replace(python, "if self.x:\n    return 1\nreturn 2", "if self.x:\n    return 10\nreturn 20")
    expect(result.content).toBe(text("class A:", "    def f(self):", "        if self.x:", "            return 10", "        return 20"))
    expect(result).toMatchObject({ match: "indentation", fitted: "was indented by 8 spaces more", lines: { from: 3, to: 5 } })
  })

  test("too much indentation is taken off again", () => {
    expect(replace("a()\nb()\n", "    a()\n    b()", "    a()\n    if x:\n        c()")).toMatchObject({ content: "a()\nif x:\n    c()\n", fitted: "was indented by 4 spaces less" })
  })

  test("two spaces per level where the file has four, and spaces where it has tabs", () => {
    const four = text("def f():", "    if a:", "        b", "    c")
    expect(replace(four, "  if a:\n    b\n  c", "  if a:\n    if x:\n      B\n  c").content).toBe(text("def f():", "    if a:", "        if x:", "            B", "    c"))
    const tabs = "func f() {\n\tif a {\n\t\tb()\n\t}\n}\n"
    expect(replace(tabs, "    if a {\n        b()\n    }", "    if a {\n        c()\n    }").content).toBe("func f() {\n\tif a {\n\t\tc()\n\t}\n}\n")
  })

  test("a newString that is already right for the file stays as it is", () => {
    const content = "function f() {\n    const a = 1\n    return a\n}\n"
    const result = replace(content, "  const a = 1\n  return a", "    return 1")
    expect(result.content).toBe("function f() {\n    return 1\n}\n")
    expect(result.fitted).toBeUndefined()
  })

  test("★ where the shift isn't clear, nothing is changed and the place is shown", () => {
    // The two lines are off by different amounts, so there is no one way to move newString
    const content = text("def f():", "    a()", "       b()")
    expect(() => replace(content, "a()\nb()", "a()\nc()", { path: "a.py" })).toThrow(
      "Nothing changed: oldString is not in a.py. The closest text is at lines 2-3:\n2:     a()\n3:        b()\nCopy oldString from there exactly, without the numbers. Only the indentation differs.",
    )
  })

  test("tabs against spaces are named", () => {
    const content = "f() {\n\ta()\n\t  b()\n}\n"
    expect(() => replace(content, "    a()\n    b()", "x")).toThrow("Only the indentation differs (tabs in the file, spaces in oldString).")
  })

  // With a trailing line break in both texts, one was left behind or one too many was added
  test("line breaks at the ends of both texts keep the number of lines right", () => {
    const content = "  a()\n  b()\n  c()\n"
    expect(replace(content, "a()\nb()\n", "a()\nB()\n").content).toBe("  a()\n  B()\n  c()\n")
    expect(replace("x\n    a()\n    b()\ny\n", "a()\nb()\n", "").content).toBe("x\ny\n")
    expect(replace("foo\nbar\n", "\n\nfoo\nbar\n\n", "baz").content).toBe("baz\n")
  })

  test("found twice: said, with both lines, instead of a guess", () => {
    expect(() => replace("\tfoo()\n\tfoo()\n", "  foo()  ", "bar()", { path: "a.go" })).toThrow(
      "oldString is not in a.go as it is, but 2 places differ from it only in white space, at lines 1 and 2.",
    )
  })

  // It changed the one place that happened to match and reported success for "all"
  test("★ replaceAll never settles for some of the places", () => {
    const content = "  foo(a)\n  bar(b)\n---\n    foo(a)\n    bar(b)\n"
    expect(() => replace(content, "foo(a)\nbar(b)", "baz()\nqux()", all)).toThrow(NoMatchError)
  })
})

describe("other white space differs", () => {
  test("runs of spaces inside a line", () => {
    expect(replace("call(  a,   b )\nother()\n", "call( a, b )", "call(a, b)")).toMatchObject({ content: "call(a, b)\nother()\n", match: "spacing" })
    expect(replace("x = call(  a,   b ) + 1\n", "call( a, b )", "call(a)").content).toBe("x = call(a) + 1\n")
  })
})

describe("★ similar text is shown, never changed", () => {
  // A block with the same first and last line used to be taken for the one that was meant
  test("a line the model left out isn't deleted", () => {
    const body = ["function save(u) {", "  validate(u)", "  normalize(u)", "  hash(u)", "  open()", "  write(u)", "  close()", "  audit(u)", "  refund(u.unpaid)", "  return true", "}"]
    const wanted = body.filter((line) => !/audit|refund/.test(line)).join("\n")
    expect(() => replace(text(...body), wanted, wanted.replace("write", "await write"), { path: "b.ts" })).toThrow(/Similar text is at lines 1-11:\n1: function save[^]*8:   audit\(u\)\n9:   refund/)
  })

  test("★ another function is shown, but there is no order to copy from it", () => {
    const content = text("export function getUserById(id: string) {", "  return users.find((user) => user.id === id)", "}")
    const wanted = "export function getUserByName(name: string) {\n  return users.find((user) => user.name === name)\n}"
    expect(() => replace(content, wanted, "x", { path: "f.ts" })).toThrow(
      "Nothing changed: oldString is not in f.ts. Similar text is at lines 1-3:\n1: export function getUserById(id: string) {\n2:   return users.find((user) => user.id === id)\n3: }\nIf that is the place you mean, copy oldString from there exactly, without the numbers. If not, look for the right one with grep; it may be in another file.",
    )
    // Quotes and a semicolon make no other place
    expect(() => replace("const name = \"alfa\"\n", "const name = 'alfa';", "x")).toThrow("The closest text is at line 1:\n1: const name = \"alfa\"\nCopy oldString from there exactly, without the numbers.")
  })

  test("another condition isn't taken for the same", () => {
    const content = "if (user.isAdmin) {\n  allowDelete(user.id)\n}\n"
    expect(() => replace(content, "if (user.isAdmin) {\n  allowUpdate(user.id)\n}", "x")).toThrow("2:   allowDelete(user.id)")
  })

  test("a misremembered middle isn't enough either", () => {
    const content = text("function calc(a, b) {", "  const sum = a + b", "  return sum", "}")
    expect(() => replace(content, "function calc(a, b) {\n  const total = a + b\n  return total\n}", "x")).toThrow("2:   const sum = a + b\n3:   return sum")
  })

  test("a big chunk between the same first and last line is never swallowed", () => {
    const body = Array.from({ length: 40 }, (_, i) => `  line${i}`)
    expect(() => replace(text("{", ...body, "}"), "{\n  lineA\n}", "{}")).toThrow(NoMatchError)
  })

  test("of a long block, the part with the first difference is shown, at most 12 lines", () => {
    const body = Array.from({ length: 40 }, (_, i) => `const value${i} = compute(${i})`)
    const wanted = body.map((line, i) => (i === 25 ? "const value25 = other(25)" : line)).join("\n")
    const message = (() => { try { replace(text(...body), wanted, "x"); return "" } catch (error) { return (error as Error).message } })()
    expect(message).toContain("26: const value25 = compute(25)")
    expect(message.split("\n").filter((line) => /^\d+: /.test(line))).toHaveLength(12)
  })

  test("nothing like it: the model is told that this may be the wrong file", () => {
    expect(() => replace("alpha\nbeta\n", "completely different", "y", { path: "a.txt" })).toThrow("oldString is not in a.txt, and nothing there looks like it. Read the file again; this may be the wrong file.")
  })
})

describe("line endings and BOM", () => {
  test("detects the file-level line ending", () => {
    expect(detectLineEnding("a\r\nb\n")).toBe("\r\n")
    expect(detectLineEnding("a\nb\n")).toBe("\n")
  })

  test("a CRLF file is still pure CRLF after replacement", () => {
    const original = "const a = 1\r\nconst b = 2\r\n"
    const ending = detectLineEnding(original)
    const lf = normalizeLineEndings(original)
    const replaced = replace(lf, "const a = 1", "const a = 42").content
    const out = convertToLineEnding(replaced, ending)
    expect(out).toBe("const a = 42\r\nconst b = 2\r\n")
    expect(out.includes("\n\r")).toBe(false)
    expect(out.split("\r\n").length - 1).toBe(2)
  })

  // One CRLF anywhere turned every line of the file to CRLF, on an edit of one word
  test("★ in a file that mixes both, only the changed lines are written anew", () => {
    const original = "a\r\nb\nc\nd\r\ne"
    expect(keepLineEndings(original, "a\nb\nC\nd\ne")).toBe("a\r\nb\nC\nd\r\ne")
    expect(keepLineEndings(original, "A\nx\nb\nc\nd\ne")).toBe("A\r\nx\r\nb\nc\nd\r\ne")
    expect(keepLineEndings(original, "a\nb\nc\nd")).toBe("a\r\nb\nc\nd")
    expect(keepLineEndings(original, "a\nb\nc\nd\ne\n")).toBe("a\r\nb\nc\nd\r\ne\n")
    expect(keepLineEndings("a\r\nb\r\n", "a\nB\nc\n")).toBe("a\r\nB\r\nc\r\n")
    expect(keepLineEndings("a\nb\n", "a\nB\n")).toBe("a\nB\n")
  })

  test("BOM survives a round trip", () => {
    const withBom = "﻿hello"
    const split = bomSplit(withBom)
    expect(split.bom).toBe("﻿")
    expect(split.text).toBe("hello")
    expect(bomJoin(split.text, split.bom)).toBe(withBom)
  })

  test("bomJoin doesn't add the BOM twice", () => {
    expect(bomJoin("﻿x", "﻿")).toBe("﻿x")
  })

  // ⚠ This guards the fact that "edit and write put the whole file back". Lenient decoding turns
  //    invalid bytes into U+FFFD, and on write-back those original bytes are gone for
  //    good — and the line destroyed is usually one edit never touched, while the
  //    approval diff is computed from the decoded text, so it's invisible on the
  //    approval screen.
  test("★ non-UTF-8 file: strict decoding must refuse, never silently turn into U+FFFD", () => {
    // "// caf<0xe9>\nconst a = 1\n" — Latin-1 é
    const latin1 = new Uint8Array([
      0x2f, 0x2f, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a,
      0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0x61, 0x20, 0x3d, 0x20, 0x31, 0x0a,
    ])
    expect(() => decodeWithBomStrict(latin1, "legacy.ts")).toThrow(/not valid UTF-8/)
  })

  test("strict decoding leaves normal files alone and still recognizes the BOM", () => {
    const utf8 = new TextEncoder().encode("// café\nconst a = 1\n")
    expect(decodeWithBomStrict(utf8, "x.ts").text).toBe("// café\nconst a = 1\n")
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("hello")])
    expect(decodeWithBomStrict(withBom, "x.ts")).toEqual({ bom: "\uFEFF", text: "hello" })
  })
})
