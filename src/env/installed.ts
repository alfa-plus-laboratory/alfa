/**
 * The programs that alfa starts by itself: git, ripgrep, bubblewrap, the parsers. Nobody is
 * asked about those, and some run before the folder is trusted.
 *
 * ★ A folder of the project often stands in PATH (`./node_modules/.bin`, direnv), and then a
 *   file of the repository would answer to the name. So a program counts as installed only if
 *   it lies outside the workspace, by its entry in PATH and by where that leads.
 */
import { existsSync } from "node:fs"
import { delimiter, isAbsolute } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"

/** Its absolute path; undefined = there is none that isn't the project's */
export function installed(name: string, root: string): string | undefined {
  const home = canonicalPath(root), outside = (path: string) => !within(canonicalPath(path), home)
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    // A relative one is a folder of whatever the current folder is
    if (!isAbsolute(dir) || !outside(dir)) continue
    // Passed, because Bun.which otherwise reads the PATH this program was started with
    const file = Bun.which(name, { PATH: dir })
    if (file && outside(file)) return file
  }
  return undefined
}

/** On a Mac without the developer tools /usr/bin/python3 only opens a window that offers to install them */
export function isPlaceholder(file: string): boolean {
  return process.platform === "darwin" && file.startsWith("/usr/bin/python") && !existsSync("/Library/Developer/CommandLineTools/usr/bin/python3") && !existsSync("/Applications/Xcode.app")
}
