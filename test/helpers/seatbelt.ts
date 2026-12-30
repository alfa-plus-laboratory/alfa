/**
 * What a Seatbelt profile says about one operation on one path, worked out here: the last clause
 * that fits decides. It knows only the forms that alfa writes. Whether macOS takes a profile, and
 * reads it the same way, shows only on macOS; see test/sandbox.test.ts.
 */
type Form = string | Form[]

export function decides(profile: string): (operation: string, path: string) => "allow" | "deny" {
  let at = 0
  const skip = () => { while (/\s/.test(profile[at] ?? "")) at++ }
  const read = (): Form => {
    skip()
    if (profile[at] === "(") {
      at++
      const list: Form[] = []
      for (skip(); profile[at] !== ")"; skip()) list.push(read())
      at++
      return list
    }
    const [text] = /^(?:#"[^"]*"|"(?:[^"\\]|\\.)*"|[^\s()]+)/.exec(profile.slice(at))!
    at += text.length
    return text
  }
  const forms: Form[][] = []
  for (skip(); at < profile.length; skip()) forms.push(read() as Form[])
  const fits = ([kind, ...args]: Form[], path: string): boolean => {
    const text = () => JSON.parse(args[0] as string) as string
    switch (kind) {
      case "literal": return path === text()
      case "subpath": return path === text() || path.startsWith(`${text().replace(/\/$/, "")}/`)
      case "regex": return new RegExp((args[0] as string).slice(2, -1)).test(path)
      case "require-all": return args.every((each) => fits(each as Form[], path))
      case "require-any": return args.some((each) => fits(each as Form[], path))
      case "require-not": return !fits(args[0] as Form[], path)
      // Given by macOS while the program runs
      case "extension": return false
      default: throw new Error(`unknown: ${String(kind)}`)
    }
  }
  return (operation, path) => {
    let said: "allow" | "deny" = "deny"
    for (const [action, ...rest] of forms) {
      if (action !== "allow" && action !== "deny") continue
      const names = rest.filter((each) => typeof each === "string"), filters = rest.filter((each) => typeof each !== "string")
      if (names.some((name) => name === "default" || name === operation || (name.endsWith("*") && operation.startsWith(name.slice(0, -1)))) && (filters.length === 0 || filters.some((each) => fits(each, path)))) said = action
    }
    return said
  }
}
